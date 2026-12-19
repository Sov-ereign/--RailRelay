import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Environment preservation & safety contract for upsertLambda:
 *
 * Function-role env requirements (based on actual runtime usage):
 * - `monitor` (aws/monitor.mjs): requires DYNAMODB_TABLE and SNS_TOPIC_ARN.
 *   Does NOT require or receive API-only secrets (DEVICE_SECRET_PEPPER, MONITOR_TRIGGER_SECRET, GEMINI_API_KEY, CORS_ORIGINS).
 * - `api` (aws/api.mjs): requires DYNAMODB_TABLE, SNS_TOPIC_ARN, and MONITOR_TRIGGER_SECRET.
 *   Secure policy for DEVICE_SECRET_PEPPER:
 *   - New API deployments MUST set DEVICE_SECRET_PEPPER.
 *   - Existing API deployments that historically ran with an empty/missing pepper are kept compatible (warning only)
 *     so routine deploys do not break existing device secret hashes.
 *   - Introducing a pepper onto a historically unpeppered deployment or changing an existing non-empty pepper
 *     is blocked unless ALLOW_DEVICE_SECRET_PEPPER_CHANGE=true is explicitly set.
 *   - Losing a previously configured non-empty pepper is always blocked.
 *
 * Firebase credential transitions:
 * - Supports either FIREBASE_SERVICE_ACCOUNT_JSON or all three split keys
 *   (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY).
 * - Supplying partial split keys or supplying both JSON and split keys fails fast.
 * - Switching formats cleanly removes stale keys from the previous format.
 * - When no replacement Firebase keys are supplied, existing valid credentials are preserved untouched.
 *
 * Precedence for mergeLambdaEnv (deterministic):
 * 1. Explicit removals in REMOVE_LAMBDA_ENV_KEYS (comma-separated) win over existingEnv, suppliedEnv, AND defaultEnv.
 *    Removing role-critical keys is blocked unless ALLOW_REMOVE_CRITICAL_ENV=true.
 * 2. Non-empty, non-whitespace-only values in suppliedEnv override existingEnv (values are stored verbatim).
 * 3. defaultEnv applies only when a key is absent from both existingEnv and suppliedEnv and not explicitly removed.
 * 4. Existing keys not overridden or removed are preserved verbatim.
 *
 * Revision safety:
 * - Reads GetFunctionCommand Configuration.RevisionId and passes RevisionId to
 *   UpdateFunctionConfigurationCommand and UpdateFunctionCodeCommand.
 * - On ResourceConflictException (update in progress) or PreconditionFailedException (revision mismatch),
 *   waits, re-fetches the latest Lambda configuration, recomputes the merged environment, and retries
 *   up to `maxAttempts` times. Never retries using a stale environment snapshot.
 * - Environment variable values are never printed by this script; only key names and counts are logged.
 * Post-deploy monitor invocation:
 * - Disabled by default so routine deploys do not trigger NTES, DynamoDB, SNS, or FCM side effects.
 * - Pass the exact CLI flag `--invoke-monitor` to run one live RailRelayMonitor invocation after deploy.
 * - EventBridge scheduled monitoring behavior is unaffected.
 */
export const CRITICAL_ENV_KEYS = Object.freeze([
 'DYNAMODB_TABLE',
 'DEVICE_SECRET_PEPPER',
 'MONITOR_TRIGGER_SECRET'
]);

export const CRITICAL_ENV_KEYS_BY_ROLE = Object.freeze({
 api: Object.freeze(['DYNAMODB_TABLE', 'DEVICE_SECRET_PEPPER', 'MONITOR_TRIGGER_SECRET']),
 monitor: Object.freeze(['DYNAMODB_TABLE'])
});

export const FIREBASE_JSON_KEY = 'FIREBASE_SERVICE_ACCOUNT_JSON';
export const FIREBASE_SPLIT_KEYS = Object.freeze([
 'FIREBASE_PROJECT_ID',
 'FIREBASE_CLIENT_EMAIL',
 'FIREBASE_PRIVATE_KEY'
]);
export const FIREBASE_ENV_KEYS = Object.freeze([
 FIREBASE_JSON_KEY,
 ...FIREBASE_SPLIT_KEYS
]);

export const DEFAULT_CORS_ORIGINS =
 'https://rail-relay.vercel.app,http://localhost:5173,http://localhost:8100,capacitor://localhost,http://localhost,https://localhost';

function isBlank(value) {
 return value === undefined || value === null || String(value).trim() === '';
}

function normalizeRole(role = 'api') {
 return role === 'monitor' ? 'monitor' : 'api';
}

export function getCriticalKeysForRole(functionRole = 'api') {
 return CRITICAL_ENV_KEYS_BY_ROLE[normalizeRole(functionRole)];
}

export function parseEnvKeyList(raw = '') {
 return [...new Set(
  String(raw || '')
   .split(',')
   .map(k => k.trim())
   .filter(Boolean)
 )];
}

export function hasRailRadarKey() {
 return true;
}

export function inspectFirebaseConfig(env = {}) {
 const hasJson = !isBlank(env[FIREBASE_JSON_KEY]);
 const presentSplitKeys = FIREBASE_SPLIT_KEYS.filter(k => !isBlank(env[k]));
 const missingSplitKeys = FIREBASE_SPLIT_KEYS.filter(k => isBlank(env[k]));
 const hasAllSplit = presentSplitKeys.length === FIREBASE_SPLIT_KEYS.length;
 const hasPartialSplit = presentSplitKeys.length > 0 && missingSplitKeys.length > 0;
 return {
  hasJson,
  hasAllSplit,
  hasPartialSplit,
  presentSplitKeys,
  missingSplitKeys,
  configured: hasJson || hasAllSplit,
  hasConflict: hasJson && presentSplitKeys.length > 0
 };
}

export function hasFirebaseConfig(env = {}) {
 return inspectFirebaseConfig(env).configured;
}

export function mergeLambdaEnv({
 existingEnv = {},
 suppliedEnv = {},
 defaultEnv = {},
 removeKeys = [],
 allowRemoveCritical = false,
 functionRole = 'api'
} = {}) {
 const role = normalizeRole(functionRole);
 const criticalKeys = getCriticalKeysForRole(role);

 const base = {};
 for (const [k, v] of Object.entries(existingEnv || {})) {
  if (v !== undefined && v !== null) base[k] = String(v);
 }

 const removeSet = new Set(parseEnvKeyList(Array.isArray(removeKeys) ? removeKeys.join(',') : removeKeys));
 const blockedCritical = [...removeSet].filter(k => criticalKeys.includes(k));
 if (blockedCritical.length > 0 && !allowRemoveCritical) {
  throw new Error(
   `Refusing to remove critical ${role} Lambda env key(s) (${blockedCritical.join(', ')}). Set ALLOW_REMOVE_CRITICAL_ENV=true to override.`
  );
 }

 // Filter suppliedEnv: ignore undefined/null/whitespace-only values and keys explicitly marked for removal.
 const effectiveSupplied = {};
 const skippedRemovedSuppliedKeys = [];
 for (const [k, v] of Object.entries(suppliedEnv || {})) {
  if (isBlank(v)) continue;
  if (removeSet.has(k)) {
   skippedRemovedSuppliedKeys.push(k);
   continue;
  }
  effectiveSupplied[k] = String(v);
 }

 // Validate explicit Firebase credential transitions before mutating merged env.
 const suppliedFb = inspectFirebaseConfig(effectiveSupplied);
 if (suppliedFb.hasConflict) {
  throw new Error(
   `Conflicting Firebase credentials supplied: cannot provide both ${FIREBASE_JSON_KEY} and split key(s) (${suppliedFb.presentSplitKeys.join(', ')}).`
  );
 }
 if (suppliedFb.hasPartialSplit) {
  throw new Error(
   `Incomplete split Firebase credentials supplied: missing ${suppliedFb.missingSplitKeys.join(', ')}. Provide all split keys (${FIREBASE_SPLIT_KEYS.join(', ')}) or ${FIREBASE_JSON_KEY}.`
  );
 }

 const merged = { ...base };
 const updatedKeys = [];
 const preservedKeys = [];
 const removedKeys = [];
 const defaultedKeys = [];

 // 1. Explicit removals always win over existingEnv, suppliedEnv, and defaultEnv.
 for (const key of removeSet) {
  if (Object.hasOwn(merged, key)) {
   delete merged[key];
   removedKeys.push(key);
  }
 }

 // 2. Apply non-blank supplied overrides (excluding removed keys).
 for (const [k, nextVal] of Object.entries(effectiveSupplied)) {
  if (Object.hasOwn(merged, k) && merged[k] === nextVal) {
   preservedKeys.push(k);
  } else {
   merged[k] = nextVal;
   updatedKeys.push(k);
  }
 }

 // 3. On explicit Firebase format switch, drop stale keys from the previous format.
 if (suppliedFb.hasJson && !suppliedFb.hasConflict) {
  for (const splitKey of FIREBASE_SPLIT_KEYS) {
   if (Object.hasOwn(merged, splitKey)) {
    delete merged[splitKey];
    if (!removedKeys.includes(splitKey)) removedKeys.push(splitKey);
   }
  }
 } else if (suppliedFb.hasAllSplit && !suppliedFb.hasConflict) {
  if (Object.hasOwn(merged, FIREBASE_JSON_KEY)) {
   delete merged[FIREBASE_JSON_KEY];
   if (!removedKeys.includes(FIREBASE_JSON_KEY)) removedKeys.push(FIREBASE_JSON_KEY);
  }
 }

 // 4. Apply defaults only when absent from both existingEnv and suppliedEnv and not explicitly removed.
 for (const [k, v] of Object.entries(defaultEnv || {})) {
  if (isBlank(v) || removeSet.has(k)) continue;
  if (!Object.hasOwn(merged, k)) {
   merged[k] = String(v);
   defaultedKeys.push(k);
  }
 }

 const updatedSet = new Set(updatedKeys);
 for (const k of Object.keys(base)) {
  if (Object.hasOwn(merged, k) && !updatedSet.has(k) && !preservedKeys.includes(k)) {
   preservedKeys.push(k);
  }
 }

 return {
  merged,
  updatedKeys: updatedKeys.sort(),
  preservedKeys: preservedKeys.sort(),
  removedKeys: removedKeys.sort(),
  defaultedKeys: defaultedKeys.sort(),
  skippedRemovedSuppliedKeys: skippedRemovedSuppliedKeys.sort()
 };
}

export function validateLambdaEnv(
 env = {},
 {
  functionName = 'Lambda',
  functionRole = 'api',
  existingEnv = null,
  allowPepperChange = false
 } = {}
) {
 const role = normalizeRole(functionRole);
 const errors = [];
 const warnings = [];

 if (isBlank(env.DYNAMODB_TABLE)) {
  errors.push('DYNAMODB_TABLE is missing from the effective environment.');
 }
 if (isBlank(env.SNS_TOPIC_ARN)) {
  errors.push('SNS_TOPIC_ARN is missing from the effective environment.');
 }

 if (role === 'api') {
  const isNew = existingEnv === null;
  const hadPepper = existingEnv ? !isBlank(existingEnv.DEVICE_SECRET_PEPPER) : false;
  const hasPepper = !isBlank(env.DEVICE_SECRET_PEPPER);

  if (isNew) {
   if (!hasPepper) {
    errors.push('DEVICE_SECRET_PEPPER is required for new API Lambda deployments.');
   }
  } else if (hadPepper && !hasPepper) {
   errors.push('DEVICE_SECRET_PEPPER is missing from the effective environment (existing device hashes require it).');
  } else if (!hadPepper && hasPepper && !allowPepperChange) {
   errors.push(
    'Refusing to introduce DEVICE_SECRET_PEPPER onto an existing API Lambda that historically had an empty/missing pepper (existing device hashes would fail verification). Set ALLOW_DEVICE_SECRET_PEPPER_CHANGE=true to proceed intentionally.'
   );
  } else if (!hadPepper && !hasPepper) {
   warnings.push(
    `${functionName}: DEVICE_SECRET_PEPPER is unset (preserving historical empty-pepper compatibility for existing registered devices).`
   );
  } else if (hadPepper && hasPepper && String(existingEnv.DEVICE_SECRET_PEPPER) !== String(env.DEVICE_SECRET_PEPPER)) {
   if (!allowPepperChange) {
    errors.push(
     'Refusing to change existing DEVICE_SECRET_PEPPER value (previously registered device secrets would fail verification). Set ALLOW_DEVICE_SECRET_PEPPER_CHANGE=true to proceed intentionally.'
    );
   } else {
    warnings.push(`${functionName}: DEVICE_SECRET_PEPPER value changed; previously registered device secrets will fail verification.`);
   }
  }

  if (isBlank(env.MONITOR_TRIGGER_SECRET)) {
   errors.push('MONITOR_TRIGGER_SECRET is missing from the effective environment (POST /api/monitor/run requires it).');
  }
 }

 const existingFb = existingEnv ? inspectFirebaseConfig(existingEnv) : null;
 const effectiveFb = inspectFirebaseConfig(env);

 if (effectiveFb.hasConflict) {
  errors.push(
   `Conflicting Firebase credentials in effective environment: both ${FIREBASE_JSON_KEY} and split key(s) (${effectiveFb.presentSplitKeys.join(', ')}) are present.`
  );
 }
 if (effectiveFb.hasPartialSplit) {
  errors.push(
   `Incomplete split Firebase credentials in effective environment: missing ${effectiveFb.missingSplitKeys.join(', ')}.`
  );
 }
 if (existingFb?.configured && !effectiveFb.configured) {
  errors.push('Firebase configuration would be lost compared to existing Lambda environment. Aborting.');
 } else if (!effectiveFb.configured && !effectiveFb.hasPartialSplit && !effectiveFb.hasConflict) {
  warnings.push(`${functionName}: No Firebase credentials configured; FCM push delivery will remain disabled.`);
 }

 if (errors.length > 0) {
  throw new Error(`${functionName} configuration validation failed:\n- ${errors.join('\n- ')}`);
 }

 return { warnings };
}

export function isUpdateInProgressError(err) {
 if (!err) return false;
 return (
  err.name === 'ResourceConflictException' &&
  /in progress|cannot perform this operation|update is currently|pending/i.test(String(err.message || ''))
 );
}

export function isRetryableLambdaConflictError(err) {
 if (!err) return false;
 return err.name === 'PreconditionFailedException' || isUpdateInProgressError(err);
}

const region = process.env.AWS_REGION || 'ap-south-1';
const tableName = process.env.DYNAMODB_TABLE || 'RailRelayTable';
const topicArn = process.env.SNS_TOPIC_ARN || '';
const scheduleExpression = process.env.MONITOR_SCHEDULE || 'rate(15 minutes)';

const isEntrypoint = (() => {
 try {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
 } catch {
  return false;
 }
})();

let iam;
let lambda;
let events;
let apigw;
let iamSdk;
let lambdaSdk;
let eventsSdk;
let apigwSdk;

async function ensureAwsSdks() {
 if (iamSdk && lambdaSdk && eventsSdk && apigwSdk) return;
 [apigwSdk, eventsSdk, iamSdk, lambdaSdk] = await Promise.all([
  import('@aws-sdk/client-apigatewayv2'),
  import('@aws-sdk/client-eventbridge'),
  import('@aws-sdk/client-iam'),
  import('@aws-sdk/client-lambda')
 ]);
}

function buildLambdaZip(entryFile, workDir, name) {
 const outCjs = path.join(workDir, `${name}-index.cjs`);
 const zipPath = path.join(workDir, `${name}.zip`);
 const esbuildBin = path.resolve('node_modules/.bin/esbuild');

 execFileSync(esbuildBin, [
  path.resolve(entryFile),
  '--bundle',
  '--platform=node',
  '--target=node22',
  '--format=cjs',
  `--outfile=${outCjs}`
 ], { stdio: 'inherit' });

 execFileSync('node', ['-e', `const m = require(${JSON.stringify(outCjs)}); if (typeof m.handler !== 'function') throw new Error('Missing handler export in ${name}');`], {
  stdio: 'inherit',
  env: { ...process.env, AWS_LAMBDA_FUNCTION_NAME: 'local-check' }
 });

 execFileSync('python3', [
  '-c',
  'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED); z.write(sys.argv[2], "index.cjs"); z.close()',
  zipPath,
  outCjs
 ], { stdio: 'inherit' });

 return readFileSync(zipPath);
}

async function resolveAccountId() {
 const arnMatch = topicArn.match(/^arn:aws:sns:[^:]+:(\d{12}):/);
 if (arnMatch) return arnMatch[1];
 const user = await iam.send(new iamSdk.GetUserCommand({}));
 return user.User.Arn.split(':')[4];
}

export function buildLambdaRolePolicy({ accountId, functionRole = 'api', smsEnabled = false, policyTopicArn = topicArn } = {}) {
 const role = normalizeRole(functionRole);
 const functionName = role === 'api' ? 'RailRelayApi' : 'RailRelayMonitor';
 const tableArn = `arn:aws:dynamodb:${region}:${accountId}:table/${tableName}`;
 const logGroupArn = `arn:aws:logs:${region}:${accountId}:log-group:/aws/lambda/${functionName}`;
 const statements = [
  {
   Effect: 'Allow',
   Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query'],
   Resource: [tableArn]
  },
  { Effect: 'Allow', Action: ['dynamodb:Query'], Resource: [`${tableArn}/index/GSI1`] },
  {
   Effect: 'Allow',
   Action: ['sns:Publish'],
   Resource: [policyTopicArn]
  },
  {
   Effect: 'Allow',
   Action: ['logs:CreateLogGroup'],
   Resource: [logGroupArn]
  },
  {
   Effect: 'Allow',
   Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
   Resource: [`${logGroupArn}:*`]
  }
 ];
 if (smsEnabled) {
  statements.push({
   Effect: 'Allow',
   Action: ['sns:Publish'],
   Resource: '*',
   Condition: { StringEquals: { 'sns:Protocol': 'sms' } }
  });
 }
 return { Version: '2012-10-17', Statement: statements };
}

export async function ensureLambdaRole(accountId, functionRole = 'api') {
 const { CreateRoleCommand, GetRoleCommand, PutRolePolicyCommand } = iamSdk;
 const role = normalizeRole(functionRole);
 const roleName = role === 'api' ? 'RailRelayApiRole' : 'RailRelayMonitorRole';
 const functionName = role === 'api' ? 'RailRelayApi' : 'RailRelayMonitor';
 const assumeRolePolicy = JSON.stringify({
  Version: '2012-10-17',
  Statement: [{
   Effect: 'Allow',
   Principal: { Service: 'lambda.amazonaws.com' },
   Action: 'sts:AssumeRole'
  }]
 });

 let roleArn;
 let created = false;
 try {
  const existing = await iam.send(new GetRoleCommand({ RoleName: roleName }));
  roleArn = existing.Role.Arn;
 } catch (e) {
  if (e.name !== 'NoSuchEntityException') throw e;
  const res = await iam.send(new CreateRoleCommand({
   RoleName: roleName,
   AssumeRolePolicyDocument: assumeRolePolicy,
   Description: `Execution role for ${functionName}`
  }));
  roleArn = res.Role.Arn;
  created = true;
 }

 const inlinePolicy = JSON.stringify(buildLambdaRolePolicy({
  accountId,
  functionRole: role,
  smsEnabled: process.env.SNS_SMS_ENABLED === 'true'
 }));

 await iam.send(new PutRolePolicyCommand({
  RoleName: roleName,
  PolicyName: 'RailRelayLeastPrivilege',
  PolicyDocument: inlinePolicy
 }));

 if (created) {
  console.log('Waiting 12s for IAM role propagation...');
  await new Promise(r => setTimeout(r, 12000));
 }
 return roleArn;
}

export async function upsertLambda({
 name,
 description,
 zipBuffer,
 roleArn,
 functionRole = 'api',
 envVars = {},
 defaultEnv = {},
 removeKeys = [],
 allowRemoveCritical = false,
 allowPepperChange = false,
 maxAttempts = 3,
 lambdaClient = lambda,
 commands = null,
 waitActive = null,
 waitUpdated = null
}) {
 const sdk = commands || lambdaSdk || (await import('@aws-sdk/client-lambda'));
 const {
  GetFunctionCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  CreateFunctionCommand
 } = sdk;
 const activeWait = waitActive || sdk.waitUntilFunctionActiveV2;
 const updatedWait = waitUpdated || sdk.waitUntilFunctionUpdatedV2;

 let lastConflictError = null;
 for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  let existing;
  let exists = false;
  try {
   existing = await lambdaClient.send(new GetFunctionCommand({ FunctionName: name }));
   if (!existing?.Configuration) {
    throw new Error(`${name}: GetFunctionCommand returned no Configuration; aborting to avoid destructive env overwrite.`);
   }
   exists = true;
  } catch (e) {
   if (e.name !== 'ResourceNotFoundException') {
    throw new Error(`${name}: Failed to retrieve existing Lambda configuration (${e.name || 'Error'}: ${e.message}). Aborting to avoid destructive env overwrite.`);
   }
  }

  const existingEnv = exists ? (existing.Configuration.Environment?.Variables || {}) : {};
  const { merged, updatedKeys, preservedKeys, removedKeys, defaultedKeys, skippedRemovedSuppliedKeys } = mergeLambdaEnv({
   existingEnv,
   suppliedEnv: envVars,
   defaultEnv,
   removeKeys,
   allowRemoveCritical,
   functionRole
  });

  const { warnings } = validateLambdaEnv(merged, {
   functionName: name,
   functionRole,
   existingEnv: exists ? existingEnv : null,
   allowPepperChange
  });
  for (const w of warnings) console.warn(`Warning: ${w}`);

  console.log(
   `${name} env merge (attempt ${attempt}/${maxAttempts}): ${preservedKeys.length} preserved, ${updatedKeys.length} updated, ${defaultedKeys.length} defaulted, ${removedKeys.length} removed` +
   (updatedKeys.length ? ` (updated keys: ${updatedKeys.join(', ')})` : '') +
   (removedKeys.length ? ` (removed keys: ${removedKeys.join(', ')})` : '') +
   (skippedRemovedSuppliedKeys.length ? ` (explicitly removed over supplied: ${skippedRemovedSuppliedKeys.join(', ')})` : '')
  );

  if (!exists) {
   try {
    const created = await lambdaClient.send(new CreateFunctionCommand({
     FunctionName: name,
     Description: description,
     Runtime: 'nodejs22.x',
     Role: roleArn,
     Handler: 'index.handler',
     Code: { ZipFile: zipBuffer },
     Timeout: 20,
     MemorySize: 256,
     Environment: { Variables: merged }
    }));
    await activeWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
    return created.FunctionArn;
   } catch (err) {
    if (!isRetryableLambdaConflictError(err) || attempt === maxAttempts) throw err;
    lastConflictError = err;
    console.warn(`${name}: create conflict (attempt ${attempt}/${maxAttempts}); re-fetching configuration before retry...`);
    await updatedWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
    continue;
   }
  }

  const fnArn = existing.Configuration.FunctionArn;
  const configRevisionId = existing.Configuration.RevisionId;

  if (existing.Configuration.State === 'Pending') {
   await activeWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
   continue;
  }
  if (existing.Configuration.LastUpdateStatus === 'InProgress') {
   await updatedWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
   continue;
  }

  const envUnchanged =
   updatedKeys.length === 0 &&
   removedKeys.length === 0 &&
   defaultedKeys.length === 0;
  const needsConfigUpdate =
   !envUnchanged ||
   existing.Configuration.Description !== description ||
   existing.Configuration.Role !== roleArn ||
   existing.Configuration.Handler !== 'index.handler' ||
   existing.Configuration.Runtime !== 'nodejs22.x' ||
   existing.Configuration.Timeout !== 20 ||
   existing.Configuration.MemorySize !== 256;

  try {
   let codeRevisionId = configRevisionId;
   if (needsConfigUpdate) {
    const configRes = await lambdaClient.send(new UpdateFunctionConfigurationCommand({
     FunctionName: name,
     Description: description,
     Role: roleArn,
     Handler: 'index.handler',
     Runtime: 'nodejs22.x',
     Timeout: 20,
     MemorySize: 256,
     Environment: { Variables: merged },
     ...(configRevisionId ? { RevisionId: configRevisionId } : {})
    }));
    await updatedWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
    codeRevisionId = configRes?.RevisionId ?? configRevisionId;
   }

   await lambdaClient.send(new UpdateFunctionCodeCommand({
    FunctionName: name,
    ZipFile: zipBuffer,
    ...(codeRevisionId ? { RevisionId: codeRevisionId } : {})
   }));
   await updatedWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
   return fnArn;
  } catch (err) {
   if (!isRetryableLambdaConflictError(err)) throw err;
   lastConflictError = err;
   if (attempt === maxAttempts) {
    throw new Error(
     `${name}: Aborted after ${maxAttempts} attempt(s) due to concurrent Lambda update or revision conflict (${err.name}: ${err.message}).`
    );
   }
   console.warn(`${name}: ${err.name} on attempt ${attempt}/${maxAttempts}; waiting, re-fetching latest config, and recomputing env before retry...`);
   await updatedWait({ client: lambdaClient, maxWaitTime: 120 }, { FunctionName: name });
  }
 }

 throw new Error(
  `${name}: Aborted after ${maxAttempts} attempt(s) without completing update${lastConflictError ? ` (${lastConflictError.name}: ${lastConflictError.message})` : ''}.`
 );
}

async function ensurePermission(params) {
 try {
  await lambda.send(new lambdaSdk.AddPermissionCommand(params));
 } catch (e) {
  if (e.name !== 'ResourceConflictException') throw e;
 }
}

async function ensureEventBridgeRule(monitorArn) {
 const { PutRuleCommand, PutTargetsCommand } = eventsSdk;
 const ruleName = 'RailRelayTrainWatchSchedule';
 const rule = await events.send(new PutRuleCommand({
  Name: ruleName,
  ScheduleExpression: scheduleExpression,
  State: 'ENABLED',
  Description: 'Periodically triggers RailRelayMonitor Lambda to check train delays and send SNS risk alerts'
 }));
 await ensurePermission({
  FunctionName: 'RailRelayMonitor',
  StatementId: 'AllowEventBridgeInvoke',
  Action: 'lambda:InvokeFunction',
  Principal: 'events.amazonaws.com',
  SourceArn: rule.RuleArn
 });
 await events.send(new PutTargetsCommand({
  Rule: ruleName,
  Targets: [{ Id: 'RailRelayMonitorTarget', Arn: monitorArn }]
 }));
 return rule.RuleArn;
}

export const API_THROTTLE_POLICY = Object.freeze({ rateLimit: 20, burstLimit: 40 });

export function buildDefaultRouteSettings(existingSettings = {}) {
 return {
  ...existingSettings,
  ThrottlingRateLimit: API_THROTTLE_POLICY.rateLimit,
  ThrottlingBurstLimit: API_THROTTLE_POLICY.burstLimit
 };
}

export function buildRouteSettings(existingRouteSettings = {}) {
 return Object.fromEntries(Object.entries(existingRouteSettings || {}).map(([routeKey, settings]) => [
  routeKey,
  {
   ...settings,
   ThrottlingRateLimit: API_THROTTLE_POLICY.rateLimit,
   ThrottlingBurstLimit: API_THROTTLE_POLICY.burstLimit
  }
 ]));
}

function stageHasThrottlePolicy(stage) {
 const defaults = stage?.DefaultRouteSettings || {};
 if (defaults.ThrottlingRateLimit !== API_THROTTLE_POLICY.rateLimit ||
     defaults.ThrottlingBurstLimit !== API_THROTTLE_POLICY.burstLimit) return false;
 return Object.values(stage?.RouteSettings || {}).every(settings =>
  settings?.ThrottlingRateLimit === API_THROTTLE_POLICY.rateLimit &&
  settings?.ThrottlingBurstLimit === API_THROTTLE_POLICY.burstLimit
 );
}

async function ensureDefaultStage({ apiId, stages, gateway, commands }) {
 const defaultStage = (stages.Items || []).find(stage => stage.StageName === '$default');
 if (defaultStage && stageHasThrottlePolicy(defaultStage)) return defaultStage;

 const defaultRouteSettings = buildDefaultRouteSettings(defaultStage?.DefaultRouteSettings);
 const routeSettings = buildRouteSettings(defaultStage?.RouteSettings);
 if (defaultStage?.ApiGatewayManaged) {
  throw new Error(
   `Cannot reconcile throttling for API Gateway $default stage on API ${apiId}: this stage is managed by API Gateway and cannot be modified through the API Gateway API. Its current throttle settings differ from the required 20 requests/second and burst 40; update the API through the service that created the managed stage.`
  );
 }

 try {
  if (!defaultStage) {
   return await gateway.send(new commands.CreateStageCommand({
    ApiId: apiId,
    StageName: '$default',
    AutoDeploy: true,
    DefaultRouteSettings: defaultRouteSettings
   }));
  }
  return await gateway.send(new commands.UpdateStageCommand({
   ApiId: apiId,
   StageName: '$default',
   DefaultRouteSettings: defaultRouteSettings,
   RouteSettings: routeSettings
  }));
 } catch (cause) {
  const action = defaultStage ? 'update' : 'create';
  throw new Error(
   `Failed to ${action} API Gateway $default stage throttling for API ${apiId}; no API integration, route, or Lambda permission updates were attempted after stage reconciliation failed. Earlier deployment steps or API creation may already have completed.`,
   { cause }
  );
 }
}

export async function ensureHttpApi(apiLambdaArn, accountId, {
 gateway = apigw,
 commands = apigwSdk,
 addLambdaPermission = ensurePermission
} = {}) {
 const {
  CreateApiCommand,
  CreateIntegrationCommand,
  CreateRouteCommand,
  GetApisCommand,
  GetIntegrationsCommand,
  GetRoutesCommand,
  UpdateIntegrationCommand
 } = commands;
 const apiName = 'RailRelayHttpApi';
 const list = await gateway.send(new GetApisCommand({}));
 let api = (list.Items || []).find(a => a.Name === apiName);
 if (!api) {
  api = await gateway.send(new CreateApiCommand({
   Name: apiName,
   ProtocolType: 'HTTP',
   Description: 'RailRelay serverless HTTP API'
  }));
 }
 const apiId = api.ApiId;

 // Reconcile stage throttling before changing integrations or routes. A failed
 // stage update must stop API Gateway mutations instead of leaving a partially
 // rewired API with the old throttle policy.
 let stages;
 try {
  stages = await gateway.send(new commands.GetStagesCommand({ ApiId: apiId }));
 } catch (cause) {
  throw new Error(
   `Failed to retrieve API Gateway stages for API ${apiId}; no stage reconciliation or API integration, route, or Lambda permission setup was attempted. Earlier deployment steps, including Lambda and EventBridge updates, or API creation may already have completed and were not rolled back.`,
   { cause }
  );
 }
 await ensureDefaultStage({ apiId, stages, gateway, commands });

 try {
  const integrations = await gateway.send(new GetIntegrationsCommand({ ApiId: apiId }));
  let integration = (integrations.Items || [])[0];
  if (!integration) {
   integration = await gateway.send(new CreateIntegrationCommand({
    ApiId: apiId,
    IntegrationType: 'AWS_PROXY',
    IntegrationUri: apiLambdaArn,
    PayloadFormatVersion: '2.0'
   }));
  } else {
   await gateway.send(new UpdateIntegrationCommand({
    ApiId: apiId,
    IntegrationId: integration.IntegrationId,
    IntegrationType: 'AWS_PROXY',
    IntegrationUri: apiLambdaArn,
    PayloadFormatVersion: '2.0'
   }));
  }

  const routes = await gateway.send(new GetRoutesCommand({ ApiId: apiId }));
  if (!(routes.Items || []).some(r => r.RouteKey === '$default')) {
   await gateway.send(new CreateRouteCommand({
    ApiId: apiId,
    RouteKey: '$default',
    Target: `integrations/${integration.IntegrationId}`
   }));
  }

  await addLambdaPermission({
   FunctionName: 'RailRelayApi',
   StatementId: 'AllowApiGatewayInvoke',
   Action: 'lambda:InvokeFunction',
   Principal: 'apigateway.amazonaws.com',
   SourceArn: `arn:aws:execute-api:${region}:${accountId}:${apiId}/*/*`
  });
 } catch (cause) {
  throw new Error(
   `API Gateway integration, route, or Lambda permission setup failed for API ${apiId} after its $default throttle settings were reconciled; earlier changes remain applied and were not rolled back.`,
   { cause }
  );
 }

 return api.ApiEndpoint || `https://${apiId}.execute-api.${region}.amazonaws.com`;
}

export function shouldInvokeMonitor(argv = []) {
 return Array.isArray(argv) && argv.includes('--invoke-monitor');
}

export async function maybeInvokeMonitor({
 invokeMonitor = false,
 lambdaClient = lambda,
 InvokeCommandCtor = lambdaSdk?.InvokeCommand,
 functionName = 'RailRelayMonitor',
 logger = console
} = {}) {
 if (!invokeMonitor) {
  logger.log(`Skipping ${functionName} invocation (pass --invoke-monitor to run a live post-deploy cycle).`);
  return { invoked: false, skipped: true };
 }

 logger.warn(
  `Warning: --invoke-monitor was supplied; invoking live ${functionName} now (may call NTES, write DynamoDB, and dispatch SNS/FCM notifications).`
 );
 const invokeRes = await lambdaClient.send(new InvokeCommandCtor({
  FunctionName: functionName,
  Payload: Buffer.from(JSON.stringify({}))
 }));
 const monitorOutput = JSON.parse(Buffer.from(invokeRes.Payload).toString('utf8'));
 logger.log('Monitor Lambda test invoke:', JSON.stringify(monitorOutput));
 return { invoked: true, skipped: false, output: monitorOutput };
}

async function main() {
 if (!topicArn) {
  throw new Error('SNS_TOPIC_ARN must be set in .env or shell environment before deploying.');
 }

 await ensureAwsSdks();
 iam = new iamSdk.IAMClient({ region });
 lambda = new lambdaSdk.LambdaClient({ region });
 events = new eventsSdk.EventBridgeClient({ region });
 apigw = new apigwSdk.ApiGatewayV2Client({ region });

 const invokeMonitor = shouldInvokeMonitor(process.argv.slice(2));
 const removeKeys = parseEnvKeyList(process.env.REMOVE_LAMBDA_ENV_KEYS || '');
 const allowRemoveCritical = process.env.ALLOW_REMOVE_CRITICAL_ENV === 'true';
 const allowPepperChange = process.env.ALLOW_DEVICE_SECRET_PEPPER_CHANGE === 'true';

 const workDir = mkdtempSync(path.join(tmpdir(), 'railrelay-aws-'));
 try {
  console.log('Bundling Lambda artifacts...');
  const monitorZip = buildLambdaZip('aws/monitor.mjs', workDir, 'monitor');
  const apiZip = buildLambdaZip('aws/api.mjs', workDir, 'api');

  const accountId = await resolveAccountId();
  console.log(`Deploying to AWS account ${accountId} (${region})...`);

  const monitorRoleArn = await ensureLambdaRole(accountId, 'monitor');
  const apiRoleArn = await ensureLambdaRole(accountId, 'api');
  console.log('IAM roles ready:', 'RailRelayMonitorRole', 'RailRelayApiRole');

  const monitorEnv = {
   NODE_ENV: 'production',
   DYNAMODB_TABLE: tableName,
   SNS_TOPIC_ARN: topicArn,
   SNS_SMS_ENABLED: process.env.SNS_SMS_ENABLED,
   FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
   FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
   FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
   FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY
  };

  const apiEnv = {
   ...monitorEnv,
   GEMINI_API_KEY: process.env.GEMINI_API_KEY,
   DEVICE_SECRET_PEPPER: process.env.DEVICE_SECRET_PEPPER,
   MONITOR_TRIGGER_SECRET: process.env.MONITOR_TRIGGER_SECRET,
   CORS_ORIGINS: process.env.CORS_ORIGINS
  };

  const commonDefaults = {
   SNS_SMS_ENABLED: 'false'
  };

  const monitorArn = await upsertLambda({
   name: 'RailRelayMonitor',
   description: 'EventBridge-triggered Lambda calculating train delays and connection risk',
   zipBuffer: monitorZip,
   roleArn: monitorRoleArn,
   functionRole: 'monitor',
   envVars: monitorEnv,
   defaultEnv: commonDefaults,
   removeKeys,
   allowRemoveCritical
  });
  console.log('Monitor Lambda ready:', monitorArn);

  const ruleArn = await ensureEventBridgeRule(monitorArn);
  console.log('EventBridge Schedule ready:', ruleArn);

  const apiArn = await upsertLambda({
   name: 'RailRelayApi',
   description: 'RailRelay HTTP API Lambda backed by DynamoDB and SNS',
   zipBuffer: apiZip,
   roleArn: apiRoleArn,
   functionRole: 'api',
   envVars: apiEnv,
   defaultEnv: {
    ...commonDefaults,
    CORS_ORIGINS: DEFAULT_CORS_ORIGINS
   },
   removeKeys,
   allowRemoveCritical,
   allowPepperChange
  });
  console.log('API Lambda ready:', apiArn);

  const apiUrl = await ensureHttpApi(apiArn, accountId);
  console.log('API Gateway URL:', apiUrl);

  await maybeInvokeMonitor({
   invokeMonitor,
   lambdaClient: lambda,
   InvokeCommandCtor: lambdaSdk.InvokeCommand
  });

  const healthRes = await fetch(`${apiUrl}/api/health`);
  const healthBody = await healthRes.json();
  console.log('Live API Gateway /api/health:', JSON.stringify(healthBody));
 } finally {
  rmSync(workDir, { recursive: true, force: true });
 }
}

if (isEntrypoint) {
 await main();
}
