import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  inspectFirebaseConfig,
  buildLambdaRolePolicy,
  API_THROTTLE_POLICY,
  ensureHttpApi,
  maybeInvokeMonitor,
  mergeLambdaEnv,
  shouldInvokeMonitor,
  upsertLambda,
  validateLambdaEnv,
} from '../aws/deploy.mjs';
import {
  isApiOnlyMode,
  resolveUpdateTargets,
  runPairedCodeUpdate,
  updateLambdaCodeSafe,
} from '../aws/update-api.mjs';
import { createNotifier, getAwsStatus } from '../backend/aws.js';

const BASE_EXISTING = {
  DYNAMODB_TABLE: 'RailRelayTable',
  SNS_TOPIC_ARN: 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts',
  SNS_SMS_ENABLED: 'false',
  TEST_PROVIDER_API_KEY: 'rr-secret-existing',
  DEVICE_SECRET_PEPPER: 'pepper-secret-existing-12345',
  MONITOR_TRIGGER_SECRET: 'monitor-secret-existing-12345',
  FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"rr-prod","private_key":"FAKE_KEY"}',
  CORS_ORIGINS: 'https://custom.example.com',
  CUSTOM_REMOTE_FLAG: 'keep-me',
};

const API_GATEWAY_COMMANDS = Object.fromEntries([
  'CreateApiCommand', 'CreateIntegrationCommand', 'CreateRouteCommand', 'CreateStageCommand',
  'GetApisCommand', 'GetIntegrationsCommand', 'GetRoutesCommand', 'GetStagesCommand',
  'UpdateIntegrationCommand', 'UpdateStageCommand',
].map(name => {
  const Command = class { constructor(input) { this.input = input; } };
  Object.defineProperty(Command, 'name', { value: name });
  return [name, Command];
}));

function makeApiGatewayHarness({ stages = [], integrations = [{ IntegrationId: 'integration-1' }], routes = [{ RouteKey: '$default' }], fail = null } = {}) {
  const calls = [];
  const gateway = {
    async send(command) {
      const name = command.constructor.name;
      calls.push({ name, input: command.input });
      if (name === fail?.name) throw fail.error;
      if (name === 'GetApisCommand') return { Items: [{ ApiId: 'api-1', Name: 'RailRelayHttpApi', ApiEndpoint: 'https://api-1.execute-api.test' }] };
      if (name === 'GetStagesCommand') return { Items: stages };
      if (name === 'CreateStageCommand') {
        const stage = { StageName: '$default', ...command.input };
        stages.push(stage);
        return stage;
      }
      if (name === 'UpdateStageCommand') {
        const stage = stages.find(item => item.StageName === '$default');
        Object.assign(stage, command.input);
        return stage;
      }
      if (name === 'GetIntegrationsCommand') return { Items: integrations };
      if (name === 'GetRoutesCommand') return { Items: routes };
      return {};
    },
  };
  return { calls, gateway, stages };
}

test('mergeLambdaEnv preserves existing variables, merges non-empty overrides, and applies defaults only when absent', () => {
  const result = mergeLambdaEnv({
    existingEnv: BASE_EXISTING,
    suppliedEnv: {
      TEST_PROVIDER_API_KEY: '',
      FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
      DEVICE_SECRET_PEPPER: null,
      TEST_PROVIDER_FALLBACK_API_KEY: 'rr-fallback-new',
    },
    defaultEnv: {
      SNS_SMS_ENABLED: 'true',
      CORS_ORIGINS: 'https://default.example.com',
      NEW_DEFAULT_ONLY: 'applied',
    },
  });

  assert.equal(result.merged.TEST_PROVIDER_API_KEY, 'rr-secret-existing');
  assert.equal(result.merged.FIREBASE_SERVICE_ACCOUNT_JSON, BASE_EXISTING.FIREBASE_SERVICE_ACCOUNT_JSON);
  assert.equal(result.merged.DEVICE_SECRET_PEPPER, BASE_EXISTING.DEVICE_SECRET_PEPPER);
  assert.equal(result.merged.MONITOR_TRIGGER_SECRET, BASE_EXISTING.MONITOR_TRIGGER_SECRET);
  assert.equal(result.merged.CUSTOM_REMOTE_FLAG, 'keep-me');
  assert.equal(result.merged.SNS_SMS_ENABLED, 'false');
  assert.equal(result.merged.CORS_ORIGINS, 'https://custom.example.com');
  assert.equal(result.merged.TEST_PROVIDER_FALLBACK_API_KEY, 'rr-fallback-new');
  assert.equal(result.merged.NEW_DEFAULT_ONLY, 'applied');
  assert.deepEqual(result.updatedKeys, ['TEST_PROVIDER_FALLBACK_API_KEY']);
  assert.deepEqual(result.defaultedKeys, ['NEW_DEFAULT_ONLY']);
  assert.deepEqual(result.removedKeys, []);
});

test('mergeLambdaEnv requires explicit opt-in for removal and guards critical keys', () => {
  assert.throws(
    () => mergeLambdaEnv({ existingEnv: BASE_EXISTING, removeKeys: ['DEVICE_SECRET_PEPPER'] }),
    /Refusing to remove critical api Lambda env key/
  );
  assert.throws(
    () => mergeLambdaEnv({ existingEnv: BASE_EXISTING, removeKeys: ['MONITOR_TRIGGER_SECRET'] }),
    /Refusing to remove critical api Lambda env key/
  );

  const removed = mergeLambdaEnv({
    existingEnv: BASE_EXISTING,
    removeKeys: ['CUSTOM_REMOTE_FLAG', 'NON_EXISTENT'],
  });
  assert.equal('CUSTOM_REMOTE_FLAG' in removed.merged, false);
  assert.equal(removed.merged.DEVICE_SECRET_PEPPER, BASE_EXISTING.DEVICE_SECRET_PEPPER);
  assert.deepEqual(removed.removedKeys, ['CUSTOM_REMOTE_FLAG']);

  const overrideCritical = mergeLambdaEnv({
    existingEnv: BASE_EXISTING,
    removeKeys: ['MONITOR_TRIGGER_SECRET'],
    allowRemoveCritical: true,
  });
  assert.equal('MONITOR_TRIGGER_SECRET' in overrideCritical.merged, false);
});

test('validateLambdaEnv enforces critical secrets, Firebase preservation, and never leaks values', () => {
  assert.throws(
    () => validateLambdaEnv({ ...BASE_EXISTING, DEVICE_SECRET_PEPPER: '' }, { functionName: 'RailRelayApi', existingEnv: BASE_EXISTING }),
    /DEVICE_SECRET_PEPPER/
  );
  assert.throws(
    () => validateLambdaEnv({ ...BASE_EXISTING, MONITOR_TRIGGER_SECRET: '' }, { functionName: 'RailRelayApi', existingEnv: BASE_EXISTING }),
    /MONITOR_TRIGGER_SECRET/
  );
  assert.throws(
    () => validateLambdaEnv({ ...BASE_EXISTING, FIREBASE_SERVICE_ACCOUNT_JSON: '' }, { functionName: 'RailRelayMonitor', existingEnv: BASE_EXISTING }),
    /Firebase configuration would be lost/
  );

  // Unchanged existing non-empty pepper remains valid with no pepper warning
  const unchanged = validateLambdaEnv(
    { ...BASE_EXISTING },
    { functionName: 'RailRelayApi', existingEnv: BASE_EXISTING }
  );
  assert.equal(unchanged.warnings.some(w => /DEVICE_SECRET_PEPPER/.test(w)), false);

  // Changed existing non-empty pepper is blocked by default without leaking either value
  assert.throws(
    () => validateLambdaEnv(
      { ...BASE_EXISTING, DEVICE_SECRET_PEPPER: 'new-pepper-never-log-me' },
      { functionName: 'RailRelayApi', existingEnv: BASE_EXISTING }
    ),
    err => /Refusing to change existing DEVICE_SECRET_PEPPER/.test(err.message) &&
      !err.message.includes('new-pepper-never-log-me') &&
      !err.message.includes(BASE_EXISTING.DEVICE_SECRET_PEPPER)
  );

  // Explicit opt-in permits the change and emits a warning without leaking either value
  const { warnings } = validateLambdaEnv(
    { ...BASE_EXISTING, DEVICE_SECRET_PEPPER: 'new-pepper-never-log-me' },
    { functionName: 'RailRelayApi', existingEnv: BASE_EXISTING, allowPepperChange: true }
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DEVICE_SECRET_PEPPER value changed/);
  assert.equal(warnings[0].includes('new-pepper-never-log-me'), false);
  assert.equal(warnings[0].includes(BASE_EXISTING.DEVICE_SECRET_PEPPER), false);
});

const FAKE_COMMANDS = {
  GetFunctionCommand: class GetFunctionCommand { constructor(input) { this.input = input; } },
  UpdateFunctionCodeCommand: class UpdateFunctionCodeCommand { constructor(input) { this.input = input; } },
  UpdateFunctionConfigurationCommand: class UpdateFunctionConfigurationCommand { constructor(input) { this.input = input; } },
  CreateFunctionCommand: class CreateFunctionCommand { constructor(input) { this.input = input; } },
};

test('upsertLambda fails safely when existing config cannot be retrieved', async () => {
  const calls = [];
  const fakeLambda = {
    async send(cmd) {
      calls.push(cmd.constructor.name);
      if (cmd.constructor.name === 'GetFunctionCommand') {
        throw Object.assign(new Error('Access denied'), { name: 'AccessDeniedException' });
      }
      return {};
    },
  };

  await assert.rejects(
    () => upsertLambda({
      name: 'RailRelayApi',
      description: 'test',
      zipBuffer: Buffer.from('zip'),
      roleArn: 'arn:aws:iam::123456789012:role/test',
      envVars: { TEST_PROVIDER_API_KEY: 'new-key' },
      lambdaClient: fakeLambda,
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
    }),
    /Failed to retrieve existing Lambda configuration/
  );
  assert.deepEqual(calls, ['GetFunctionCommand']);
});

test('upsertLambda preserves existing env, retries update-in-progress, and never logs values', async () => {
  const calls = [];
  let codeAttempts = 0;
  let waitedCount = 0;
  const fakeLambda = {
    async send(cmd) {
      const name = cmd.constructor.name;
      calls.push({ name, input: cmd.input });
      if (name === 'GetFunctionCommand') {
        return {
          Configuration: {
            FunctionArn: 'arn:aws:lambda:ap-south-1:123456789012:function:RailRelayApi',
            State: 'Active',
            LastUpdateStatus: 'Successful',
            Environment: { Variables: BASE_EXISTING },
          },
        };
      }
      if (name === 'UpdateFunctionCodeCommand') {
        codeAttempts += 1;
        if (codeAttempts === 1) {
          throw Object.assign(
            new Error('An update is in progress for this resource.'),
            { name: 'ResourceConflictException' }
          );
        }
        return {};
      }
      return {};
    },
  };

  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    const arn = await upsertLambda({
      name: 'RailRelayApi',
      description: 'test',
      zipBuffer: Buffer.from('zip'),
      roleArn: 'arn:aws:iam::123456789012:role/test',
      envVars: {
        TEST_PROVIDER_API_KEY: '',
        FIREBASE_SERVICE_ACCOUNT_JSON: '',
        DEVICE_SECRET_PEPPER: '',
        MONITOR_TRIGGER_SECRET: '',
        TEST_PROVIDER_FALLBACK_API_KEY: 'secret-fallback-should-not-log',
      },
      defaultEnv: { SNS_SMS_ENABLED: 'true' },
      lambdaClient: fakeLambda,
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => { waitedCount += 1; },
    });
    assert.match(arn, /RailRelayApi$/);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }

  assert.equal(codeAttempts, 2);
  assert.ok(waitedCount >= 3);
  const configCall = calls.find(c => c.name === 'UpdateFunctionConfigurationCommand');
  assert.ok(configCall);
  const sentVars = configCall.input.Environment.Variables;
  assert.equal(sentVars.FIREBASE_SERVICE_ACCOUNT_JSON, BASE_EXISTING.FIREBASE_SERVICE_ACCOUNT_JSON);
  assert.equal(sentVars.DEVICE_SECRET_PEPPER, BASE_EXISTING.DEVICE_SECRET_PEPPER);
  assert.equal(sentVars.MONITOR_TRIGGER_SECRET, BASE_EXISTING.MONITOR_TRIGGER_SECRET);
  assert.equal(sentVars.SNS_SMS_ENABLED, 'false');
  assert.equal(sentVars.TEST_PROVIDER_FALLBACK_API_KEY, 'secret-fallback-should-not-log');

  const combinedLogs = logs.join('\n');
  assert.equal(combinedLogs.includes('secret-fallback-should-not-log'), false);
  assert.equal(combinedLogs.includes(BASE_EXISTING.DEVICE_SECRET_PEPPER), false);
  assert.equal(combinedLogs.includes(BASE_EXISTING.FIREBASE_SERVICE_ACCOUNT_JSON), false);
});

const SPLIT_FIREBASE = {
  FIREBASE_PROJECT_ID: 'rr-split-proj',
  FIREBASE_CLIENT_EMAIL: 'fcm@rr-split-proj.iam.gserviceaccount.com',
  FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----',
};

test('API and Monitor have separate validation requirements and critical key guards', () => {
  const monitorEnv = {
    DYNAMODB_TABLE: 'RailRelayTable',
    SNS_TOPIC_ARN: 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts',
    TEST_PROVIDER_API_KEY: 'rr-key',
  };

  // Monitor does NOT require DEVICE_SECRET_PEPPER or MONITOR_TRIGGER_SECRET (new or existing)
  const monNew = validateLambdaEnv(monitorEnv, { functionName: 'RailRelayMonitor', functionRole: 'monitor', existingEnv: null });
  assert.equal(monNew.warnings.some(w => /No Firebase credentials/.test(w)), true);

  // Removing API-only secrets from monitor is allowed (e.g. cleaning up legacy shared env)
  const monCleaned = mergeLambdaEnv({
    existingEnv: { ...monitorEnv, DEVICE_SECRET_PEPPER: 'old-api-only', MONITOR_TRIGGER_SECRET: 'old-api-only' },
    removeKeys: ['DEVICE_SECRET_PEPPER', 'MONITOR_TRIGGER_SECRET'],
    functionRole: 'monitor',
  });
  assert.equal('DEVICE_SECRET_PEPPER' in monCleaned.merged, false);
  assert.equal('MONITOR_TRIGGER_SECRET' in monCleaned.merged, false);

  // Monitor still protects DYNAMODB_TABLE
  assert.throws(
    () => mergeLambdaEnv({ existingEnv: monitorEnv, removeKeys: ['DYNAMODB_TABLE'], functionRole: 'monitor' }),
    /Refusing to remove critical monitor Lambda env key/
  );

  // New API deployment requires both DEVICE_SECRET_PEPPER and MONITOR_TRIGGER_SECRET
  assert.throws(
    () => validateLambdaEnv(monitorEnv, { functionName: 'RailRelayApi', functionRole: 'api', existingEnv: null }),
    /DEVICE_SECRET_PEPPER is required for new API Lambda deployments[\s\S]*MONITOR_TRIGGER_SECRET/
  );
});

test('existing API deployment with historically empty/missing pepper stays compatible and guards introducing a pepper', () => {
  const legacyExisting = {
    DYNAMODB_TABLE: 'RailRelayTable',
    SNS_TOPIC_ARN: 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts',
    TEST_PROVIDER_API_KEY: 'rr-key',
    MONITOR_TRIGGER_SECRET: 'mon-secret',
    FIREBASE_SERVICE_ACCOUNT_JSON: BASE_EXISTING.FIREBASE_SERVICE_ACCOUNT_JSON,
  };

  // Keeping empty/missing pepper on an existing API Lambda is allowed with a warning
  const compat = validateLambdaEnv(legacyExisting, {
    functionName: 'RailRelayApi',
    functionRole: 'api',
    existingEnv: legacyExisting,
  });
  assert.equal(compat.warnings.some(w => /historical empty-pepper compatibility/.test(w)), true);

  // Introducing a brand-new pepper onto an existing unpeppered API Lambda is blocked by default
  assert.throws(
    () => validateLambdaEnv(
      { ...legacyExisting, DEVICE_SECRET_PEPPER: 'new-pepper-secret' },
      { functionName: 'RailRelayApi', functionRole: 'api', existingEnv: legacyExisting }
    ),
    /Refusing to introduce DEVICE_SECRET_PEPPER/
  );

  // Explicit opt-in allows intentional migration (never logging the value)
  const optedIn = validateLambdaEnv(
    { ...legacyExisting, DEVICE_SECRET_PEPPER: 'new-pepper-secret' },
    { functionName: 'RailRelayApi', functionRole: 'api', existingEnv: legacyExisting, allowPepperChange: true }
  );
  assert.equal(optedIn.warnings.join('\n').includes('new-pepper-secret'), false);
});

test('Firebase credential transitions reject partial/conflicting sets and cleanly switch formats', () => {
  // Partial split supplied fails clearly without leaking values
  assert.throws(
    () => mergeLambdaEnv({
      existingEnv: BASE_EXISTING,
      suppliedEnv: { FIREBASE_PROJECT_ID: 'only-project-no-leak' },
    }),
    err => /Incomplete split Firebase credentials/.test(err.message) &&
      /FIREBASE_CLIENT_EMAIL/.test(err.message) &&
      /FIREBASE_PRIVATE_KEY/.test(err.message) &&
      !err.message.includes('only-project-no-leak')
  );

  // Conflicting JSON + split supplied together fails clearly
  assert.throws(
    () => mergeLambdaEnv({
      existingEnv: BASE_EXISTING,
      suppliedEnv: {
        FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"a"}',
        FIREBASE_PROJECT_ID: 'b',
      },
    }),
    /Conflicting Firebase credentials supplied/
  );

  // JSON -> split transition removes stale JSON key cleanly
  const jsonToSplit = mergeLambdaEnv({
    existingEnv: BASE_EXISTING,
    suppliedEnv: SPLIT_FIREBASE,
  });
  assert.equal(BASE_EXISTING.FIREBASE_SERVICE_ACCOUNT_JSON !== undefined, true);
  assert.equal('FIREBASE_SERVICE_ACCOUNT_JSON' in jsonToSplit.merged, false);
  assert.equal(jsonToSplit.merged.FIREBASE_PROJECT_ID, SPLIT_FIREBASE.FIREBASE_PROJECT_ID);
  assert.equal(jsonToSplit.merged.FIREBASE_CLIENT_EMAIL, SPLIT_FIREBASE.FIREBASE_CLIENT_EMAIL);
  assert.equal(jsonToSplit.merged.FIREBASE_PRIVATE_KEY, SPLIT_FIREBASE.FIREBASE_PRIVATE_KEY);
  assert.equal(jsonToSplit.removedKeys.includes('FIREBASE_SERVICE_ACCOUNT_JSON'), true);
  assert.equal(inspectFirebaseConfig(jsonToSplit.merged).hasConflict, false);
  validateLambdaEnv(jsonToSplit.merged, { functionName: 'RailRelayApi', existingEnv: BASE_EXISTING });

  // Split -> JSON transition removes stale split keys cleanly
  const splitExisting = { ...jsonToSplit.merged };
  const splitToJson = mergeLambdaEnv({
    existingEnv: splitExisting,
    suppliedEnv: { FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"new-json"}' },
  });
  assert.equal(splitToJson.merged.FIREBASE_SERVICE_ACCOUNT_JSON, '{"project_id":"new-json"}');
  for (const k of Object.keys(SPLIT_FIREBASE)) {
    assert.equal(k in splitToJson.merged, false);
    assert.equal(splitToJson.removedKeys.includes(k), true);
  }
  validateLambdaEnv(splitToJson.merged, { functionName: 'RailRelayApi', existingEnv: splitExisting });

  // Pre-existing conflict in remote env is rejected by validateLambdaEnv
  assert.throws(
    () => validateLambdaEnv(
      { ...BASE_EXISTING, FIREBASE_PROJECT_ID: 'stale-split' },
      { functionName: 'RailRelayApi', existingEnv: { ...BASE_EXISTING, FIREBASE_PROJECT_ID: 'stale-split' } }
    ),
    /Conflicting Firebase credentials in effective environment/
  );
});

test('mergeLambdaEnv gives explicit removals precedence over defaults and suppliedEnv, and ignores whitespace-only values', () => {
  const result = mergeLambdaEnv({
    existingEnv: {
      ...BASE_EXISTING,
      OPTIONAL_KEEP: 'valid-value',
    },
    suppliedEnv: {
      OPTIONAL_KEEP: '   \t\n  ',
      TEST_PROVIDER_API_KEY: '   ',
      CORS_ORIGINS: 'https://should-stay-removed.example.com',
      EXTRA_REMOVED: 'should-not-apply',
    },
    defaultEnv: {
      SNS_SMS_ENABLED: 'true',
      CORS_ORIGINS: 'https://default-should-not-readd.example.com',
    },
    removeKeys: ['SNS_SMS_ENABLED', 'CORS_ORIGINS', 'EXTRA_REMOVED'],
  });

  // Explicit removals are NOT undone by defaultEnv or suppliedEnv
  assert.equal('SNS_SMS_ENABLED' in result.merged, false);
  assert.equal('CORS_ORIGINS' in result.merged, false);
  assert.equal('EXTRA_REMOVED' in result.merged, false);
  assert.deepEqual(result.removedKeys, ['CORS_ORIGINS', 'SNS_SMS_ENABLED']);
  assert.deepEqual(result.defaultedKeys, []);
  assert.deepEqual(result.skippedRemovedSuppliedKeys, ['CORS_ORIGINS', 'EXTRA_REMOVED']);

  // Whitespace-only supplied values do NOT overwrite existing valid values
  assert.equal(result.merged.OPTIONAL_KEEP, 'valid-value');
  assert.equal(result.merged.TEST_PROVIDER_API_KEY, BASE_EXISTING.TEST_PROVIDER_API_KEY);
});

test('upsertLambda passes RevisionId, re-fetches and recomputes env preserving concurrent changes on conflict', async () => {
  let getCount = 0;
  const calls = [];
  const fakeLambda = {
    async send(cmd) {
      const name = cmd.constructor.name;
      calls.push({ name, input: cmd.input });
      if (name === 'GetFunctionCommand') {
        getCount += 1;
        if (getCount === 1) {
          return {
            Configuration: {
              FunctionArn: 'arn:aws:lambda:ap-south-1:123456789012:function:RailRelayApi',
              RevisionId: 'rev-1',
              State: 'Active',
              LastUpdateStatus: 'Successful',
              Environment: { Variables: BASE_EXISTING },
            },
          };
        }
        return {
          Configuration: {
            FunctionArn: 'arn:aws:lambda:ap-south-1:123456789012:function:RailRelayApi',
            RevisionId: 'rev-2',
            State: 'Active',
            LastUpdateStatus: 'Successful',
            Environment: {
              Variables: {
                ...BASE_EXISTING,
                CONCURRENT_OPERATOR_KEY: 'preserve-from-console',
              },
            },
          },
        };
      }
      if (name === 'UpdateFunctionConfigurationCommand') {
        if (cmd.input.RevisionId === 'rev-1') {
          throw Object.assign(
            new Error('The revision ID provided does not match the latest revision ID.'),
            { name: 'PreconditionFailedException' }
          );
        }
        return { RevisionId: 'rev-3' };
      }
      return { RevisionId: 'rev-4' };
    },
  };

  await upsertLambda({
    name: 'RailRelayApi',
    description: 'test',
    zipBuffer: Buffer.from('zip'),
    roleArn: 'arn:aws:iam::123456789012:role/test',
    functionRole: 'api',
    envVars: { TEST_PROVIDER_FALLBACK_API_KEY: 'new-fallback' },
    lambdaClient: fakeLambda,
    commands: FAKE_COMMANDS,
    waitActive: async () => {},
    waitUpdated: async () => {},
  });

  assert.equal(getCount, 2);
  const configCalls = calls.filter(c => c.name === 'UpdateFunctionConfigurationCommand');
  assert.equal(configCalls.length, 2);
  assert.equal(configCalls[0].input.RevisionId, 'rev-1');
  assert.equal(configCalls[1].input.RevisionId, 'rev-2');
  assert.equal(configCalls[1].input.Environment.Variables.CONCURRENT_OPERATOR_KEY, 'preserve-from-console');
  assert.equal(configCalls[1].input.Environment.Variables.TEST_PROVIDER_FALLBACK_API_KEY, 'new-fallback');

  const codeCall = calls.find(c => c.name === 'UpdateFunctionCodeCommand');
  assert.ok(codeCall);
  assert.equal(codeCall.input.RevisionId, 'rev-3');
});

test('upsertLambda aborts safely after maxAttempts on persistent revision conflict', async () => {
  let getCount = 0;
  let configCount = 0;
  const fakeLambda = {
    async send(cmd) {
      const name = cmd.constructor.name;
      if (name === 'GetFunctionCommand') {
        getCount += 1;
        return {
          Configuration: {
            FunctionArn: 'arn:aws:lambda:ap-south-1:123456789012:function:RailRelayApi',
            RevisionId: `rev-${getCount}`,
            State: 'Active',
            LastUpdateStatus: 'Successful',
            Environment: { Variables: BASE_EXISTING },
          },
        };
      }
      if (name === 'UpdateFunctionConfigurationCommand') {
        configCount += 1;
        throw Object.assign(new Error('Revision mismatch'), { name: 'PreconditionFailedException' });
      }
      return {};
    },
  };

  await assert.rejects(
    () => upsertLambda({
      name: 'RailRelayApi',
      description: 'test',
      zipBuffer: Buffer.from('zip'),
      roleArn: 'arn:aws:iam::123456789012:role/test',
      functionRole: 'api',
      maxAttempts: 2,
      lambdaClient: fakeLambda,
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
    }),
    /Aborted after 2 attempt\(s\)/
  );
  assert.equal(getCount, 2);
  assert.equal(configCount, 2);
});

test('shouldInvokeMonitor enables monitor invocation only for exact --invoke-monitor flag', () => {
  const prevEnv = process.env.INVOKE_MONITOR;
  process.env.INVOKE_MONITOR = 'true';
  try {
    assert.equal(shouldInvokeMonitor([]), false);
    assert.equal(shouldInvokeMonitor(['--dry-run']), false);
    assert.equal(shouldInvokeMonitor(['--invoke']), false);
    assert.equal(shouldInvokeMonitor(['--monitor']), false);
    assert.equal(shouldInvokeMonitor(['--invoke-monitor=true']), false);
    assert.equal(shouldInvokeMonitor(['--invoke-monitor-now']), false);
    assert.equal(shouldInvokeMonitor(['--other', '--invoke-monitor']), true);
  } finally {
    if (prevEnv === undefined) delete process.env.INVOKE_MONITOR; else process.env.INVOKE_MONITOR = prevEnv;
  }
});

test('maybeInvokeMonitor skips by default, invokes once on opt-in with warning, and propagates errors', async () => {
  class FakeInvokeCommand {
    constructor(input) {
      this.input = input;
    }
  }

  const events = [];
  const logger = {
    log: (...args) => events.push({ level: 'log', text: args.join(' ') }),
    warn: (...args) => events.push({ level: 'warn', text: args.join(' ') }),
  };

  let invokeCount = 0;
  const fakeLambda = {
    async send(cmd) {
      invokeCount += 1;
      assert.equal(cmd.input.FunctionName, 'RailRelayMonitor');
      assert.equal(cmd.input.Payload.toString('utf8'), '{}');
      return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: { checkedJourneys: 1 } })) };
    },
  };

  // Default behavior: skip completely
  const skipRes = await maybeInvokeMonitor({
    invokeMonitor: false,
    lambdaClient: fakeLambda,
    InvokeCommandCtor: FakeInvokeCommand,
    logger,
  });
  assert.deepEqual(skipRes, { invoked: false, skipped: true });
  assert.equal(invokeCount, 0);
  assert.equal(events.some(e => e.level === 'log' && /Skipping RailRelayMonitor invocation/.test(e.text)), true);

  // Explicit opt-in: warn first, then invoke exactly once
  events.length = 0;
  const runRes = await maybeInvokeMonitor({
    invokeMonitor: true,
    lambdaClient: fakeLambda,
    InvokeCommandCtor: FakeInvokeCommand,
    logger,
  });
  assert.equal(runRes.invoked, true);
  assert.equal(runRes.skipped, false);
  assert.equal(runRes.output.statusCode, 200);
  assert.equal(invokeCount, 1);
  assert.equal(events[0].level, 'warn');
  assert.match(events[0].text, /--invoke-monitor/);
  assert.equal(events[1].level, 'log');
  assert.match(events[1].text, /Monitor Lambda test invoke:/);

  // Invocation failure is propagated cleanly
  const failingLambda = {
    async send() {
      throw new Error('Lambda invoke failed');
    },
  };
  await assert.rejects(
    () => maybeInvokeMonitor({
      invokeMonitor: true,
      lambdaClient: failingLambda,
      InvokeCommandCtor: FakeInvokeCommand,
      logger,
    }),
    /Lambda invoke failed/
  );
});

test('update-api target selection defaults to both Lambdas and enables API-only only for exact --api-only with warning', () => {
  assert.equal(isApiOnlyMode([]), false);
  assert.equal(isApiOnlyMode(['--api-only=true']), false);
  assert.equal(isApiOnlyMode(['--api']), false);
  assert.equal(isApiOnlyMode(['--invoke-monitor']), false);
  assert.equal(isApiOnlyMode(['--api-only']), true);

  const warns = [];
  const logger = { warn: (...args) => warns.push(args.join(' ')), log: () => {} };

  const defaultTargets = resolveUpdateTargets({ argv: [], env: {}, logger });
  assert.deepEqual(defaultTargets.map(t => t.name), ['RailRelayMonitor', 'RailRelayApi']);
  assert.equal(warns.length, 0);

  const customTargets = resolveUpdateTargets({
    argv: ['--api-only=true', '--other'],
    env: { MONITOR_LAMBDA_NAME: 'CustomMon', API_LAMBDA_NAME: 'CustomApi' },
    logger,
  });
  assert.deepEqual(customTargets.map(t => t.name), ['CustomMon', 'CustomApi']);
  assert.equal(warns.length, 0);

  const apiOnlyTargets = resolveUpdateTargets({
    argv: ['--api-only'],
    env: { MONITOR_LAMBDA_NAME: 'CustomMon', API_LAMBDA_NAME: 'CustomApi' },
    logger,
  });
  assert.deepEqual(apiOnlyTargets.map(t => t.name), ['CustomApi']);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /--api-only/);
  assert.match(warns[0], /incompatible code|shares/);
});

test('runPairedCodeUpdate validates all bundles before any upload and aborts all uploads on bundle failure', async () => {
  const timeline = [];
  const fakeLambda = {
    async send(cmd) {
      timeline.push(`aws:${cmd.constructor.name}:${cmd.input.FunctionName}`);
      if (cmd.constructor.name === 'GetFunctionCommand') {
        return {
          Configuration: {
            Handler: 'index.handler',
            RevisionId: 'rev-1',
            State: 'Active',
            LastUpdateStatus: 'Successful',
          },
        };
      }
      return { Version: '5', RevisionId: 'rev-2' };
    },
  };

  const results = await runPairedCodeUpdate({
    argv: [],
    env: {},
    lambdaClient: fakeLambda,
    commands: FAKE_COMMANDS,
    waitActive: async () => {},
    waitUpdated: async () => {},
    logger: { log: () => {}, warn: () => {} },
    buildBundle: ({ functionName }) => {
      timeline.push(`bundle:${functionName}`);
      return Buffer.from(`zip-${functionName}`);
    },
  });

  assert.equal(results.length, 2);
  // Both bundles must complete BEFORE the first AWS call
  assert.deepEqual(timeline.slice(0, 2), ['bundle:RailRelayMonitor', 'bundle:RailRelayApi']);
  assert.equal(timeline.slice(2).every(step => step.startsWith('aws:')), true);
  assert.equal(timeline.some(step => step.includes('UpdateFunctionConfigurationCommand')), false);
  assert.equal(timeline.some(step => step.includes('InvokeCommand')), false);

  // If the second bundle fails validation, zero AWS calls occur
  const failTimeline = [];
  await assert.rejects(
    () => runPairedCodeUpdate({
      argv: [],
      env: {},
      lambdaClient: {
        async send(cmd) {
          failTimeline.push(`aws:${cmd.constructor.name}`);
          return {};
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
      logger: { log: () => {}, warn: () => {} },
      buildBundle: ({ functionName }) => {
        failTimeline.push(`bundle:${functionName}`);
        if (functionName === 'RailRelayApi') throw new Error('RailRelayApi handler export is missing');
        return Buffer.from('zip-mon');
      },
    }),
    /handler export is missing/
  );
  assert.deepEqual(failTimeline, ['bundle:RailRelayMonitor', 'bundle:RailRelayApi']);
});

test('updateLambdaCodeSafe aborts on read failure, passes RevisionId, retries with fresh RevisionId, and never updates config or invokes monitor', async () => {
  // 1. GetFunction failure aborts safely
  const failCalls = [];
  await assert.rejects(
    () => updateLambdaCodeSafe({
      name: 'RailRelayApi',
      zipBuffer: Buffer.from('zip'),
      lambdaClient: {
        async send(cmd) {
          failCalls.push(cmd.constructor.name);
          throw Object.assign(new Error('Access denied'), { name: 'AccessDeniedException' });
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
      logger: { log: () => {}, warn: () => {} },
    }),
    /Failed to retrieve Lambda configuration/
  );
  assert.deepEqual(failCalls, ['GetFunctionCommand']);

  // 2. Conflict re-fetches fresh RevisionId and retries cleanly
  let getCount = 0;
  const calls = [];
  const res = await updateLambdaCodeSafe({
    name: 'RailRelayMonitor',
    zipBuffer: Buffer.from('zip-mon'),
    lambdaClient: {
      async send(cmd) {
        const name = cmd.constructor.name;
        calls.push({ name, input: cmd.input });
        if (name === 'GetFunctionCommand') {
          getCount += 1;
          return {
            Configuration: {
              Handler: 'index.handler',
              RevisionId: `rev-${getCount}`,
              State: 'Active',
              LastUpdateStatus: 'Successful',
            },
          };
        }
        if (name === 'UpdateFunctionCodeCommand') {
          if (cmd.input.RevisionId === 'rev-1') {
            throw Object.assign(new Error('Revision mismatch'), { name: 'PreconditionFailedException' });
          }
          return { Version: '7', RevisionId: 'rev-3' };
        }
        return {};
      },
    },
    commands: FAKE_COMMANDS,
    waitActive: async () => {},
    waitUpdated: async () => {},
    logger: { log: () => {}, warn: () => {} },
  });
  assert.equal(getCount, 2);
  assert.equal(res.version, '7');
  const codeCalls = calls.filter(c => c.name === 'UpdateFunctionCodeCommand');
  assert.equal(codeCalls.length, 2);
  assert.equal(codeCalls[0].input.RevisionId, 'rev-1');
  assert.equal(codeCalls[1].input.RevisionId, 'rev-2');
  assert.equal(calls.some(c => c.name === 'UpdateFunctionConfigurationCommand'), false);
  assert.equal(calls.some(c => c.name === 'InvokeCommand'), false);

  // 3. Persistent conflict aborts cleanly after maxAttempts
  let exhaustGets = 0;
  let exhaustCodes = 0;
  await assert.rejects(
    () => updateLambdaCodeSafe({
      name: 'RailRelayApi',
      zipBuffer: Buffer.from('zip'),
      maxAttempts: 2,
      lambdaClient: {
        async send(cmd) {
          if (cmd.constructor.name === 'GetFunctionCommand') {
            exhaustGets += 1;
            return {
              Configuration: {
                Handler: 'index.handler',
                RevisionId: `rev-${exhaustGets}`,
                State: 'Active',
                LastUpdateStatus: 'Successful',
              },
            };
          }
          if (cmd.constructor.name === 'UpdateFunctionCodeCommand') {
            exhaustCodes += 1;
            throw Object.assign(
              new Error('An update is in progress for this resource.'),
              { name: 'ResourceConflictException' }
            );
          }
          return {};
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
      logger: { log: () => {}, warn: () => {} },
    }),
    /Aborted code update after 2 attempt\(s\)/
  );
  assert.equal(exhaustGets, 2);
  assert.equal(exhaustCodes, 2);
});

test('updateLambdaCodeSafe enforces maxWaitTime: 120 and handles Pending and InProgress with bounded waiting', async () => {
  const activeWaits = [];
  const updatedWaits = [];
  let getCount = 0;

  const res = await updateLambdaCodeSafe({
    name: 'RailRelayApi',
    zipBuffer: Buffer.from('zip-api'),
    maxAttempts: 4,
    lambdaClient: {
      async send(cmd) {
        if (cmd.constructor.name === 'GetFunctionCommand') {
          getCount += 1;
          if (getCount === 1) {
            return { Configuration: { Handler: 'index.handler', RevisionId: 'rev-1', State: 'Pending', LastUpdateStatus: 'Successful' } };
          }
          if (getCount === 2) {
            return { Configuration: { Handler: 'index.handler', RevisionId: 'rev-2', State: 'Active', LastUpdateStatus: 'InProgress' } };
          }
          return { Configuration: { Handler: 'index.handler', RevisionId: 'rev-3', State: 'Active', LastUpdateStatus: 'Successful' } };
        }
        if (cmd.constructor.name === 'UpdateFunctionCodeCommand') {
          assert.equal(cmd.input.RevisionId, 'rev-3');
          return { Version: '9', RevisionId: 'rev-4' };
        }
        return {};
      },
    },
    commands: FAKE_COMMANDS,
    waitActive: async (opts, input) => { activeWaits.push({ opts, input }); },
    waitUpdated: async (opts, input) => { updatedWaits.push({ opts, input }); },
    logger: { log: () => {}, warn: () => {} },
  });

  assert.equal(res.version, '9');
  assert.equal(res.revisionId, 'rev-4');
  assert.equal(activeWaits.length, 1);
  assert.equal(activeWaits[0].opts.maxWaitTime, 120);
  assert.deepEqual(activeWaits[0].input, { FunctionName: 'RailRelayApi' });
  assert.equal(updatedWaits.length, 2); // 1 for InProgress, 1 after upload
  for (const w of updatedWaits) {
    assert.equal(w.opts.maxWaitTime, 120);
    assert.deepEqual(w.input, { FunctionName: 'RailRelayApi' });
  }

  // Stuck Pending state aborts after bounded maxAttempts without uploading
  let stuckGets = 0;
  let stuckUploads = 0;
  let stuckWaits = 0;
  await assert.rejects(
    () => updateLambdaCodeSafe({
      name: 'RailRelayMonitor',
      zipBuffer: Buffer.from('zip-mon'),
      maxAttempts: 2,
      lambdaClient: {
        async send(cmd) {
          if (cmd.constructor.name === 'GetFunctionCommand') {
            stuckGets += 1;
            return { Configuration: { Handler: 'index.handler', RevisionId: 'rev-1', State: 'Pending' } };
          }
          if (cmd.constructor.name === 'UpdateFunctionCodeCommand') stuckUploads += 1;
          return {};
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async opts => {
        assert.equal(opts.maxWaitTime, 120);
        stuckWaits += 1;
      },
      waitUpdated: async () => {},
      logger: { log: () => {}, warn: () => {} },
    }),
    /Aborted code update after 2 attempt\(s\)/
  );
  assert.equal(stuckGets, 2);
  assert.equal(stuckWaits, 2);
  assert.equal(stuckUploads, 0);
});

test('updateLambdaCodeSafe does not retry AccessDeniedException or non-matching ResourceConflictException', async () => {
  for (const [label, error] of [
    ['AccessDeniedException', Object.assign(new Error('Not authorized'), { name: 'AccessDeniedException' })],
    ['non-matching ResourceConflictException', Object.assign(new Error('Statement already exists'), { name: 'ResourceConflictException' })],
  ]) {
    let getCount = 0;
    let codeCount = 0;
    let waitCount = 0;
    await assert.rejects(
      () => updateLambdaCodeSafe({
        name: 'RailRelayApi',
        zipBuffer: Buffer.from('zip'),
        maxAttempts: 3,
        lambdaClient: {
          async send(cmd) {
            if (cmd.constructor.name === 'GetFunctionCommand') {
              getCount += 1;
              return { Configuration: { Handler: 'index.handler', RevisionId: 'rev-1', State: 'Active', LastUpdateStatus: 'Successful' } };
            }
            if (cmd.constructor.name === 'UpdateFunctionCodeCommand') {
              codeCount += 1;
              throw error;
            }
            return {};
          },
        },
        commands: FAKE_COMMANDS,
        waitActive: async () => { waitCount += 1; },
        waitUpdated: async () => { waitCount += 1; },
        logger: { log: () => {}, warn: () => {} },
      }),
      err => err === error,
      label
    );
    assert.equal(getCount, 1, `${label} should not re-fetch`);
    assert.equal(codeCount, 1, `${label} should not retry upload`);
    assert.equal(waitCount, 0, `${label} should not wait after non-retryable error`);
  }
});

test('updateLambdaCodeSafe aborts before upload on missing/empty RevisionId or handler mismatch', async () => {
  for (const badRevision of [undefined, '', '   ']) {
    let uploads = 0;
    await assert.rejects(
      () => updateLambdaCodeSafe({
        name: 'RailRelayApi',
        zipBuffer: Buffer.from('zip'),
        lambdaClient: {
          async send(cmd) {
            if (cmd.constructor.name === 'GetFunctionCommand') {
              return { Configuration: { Handler: 'index.handler', RevisionId: badRevision, State: 'Active', LastUpdateStatus: 'Successful' } };
            }
            if (cmd.constructor.name === 'UpdateFunctionCodeCommand') uploads += 1;
            return {};
          },
        },
        commands: FAKE_COMMANDS,
        waitActive: async () => {},
        waitUpdated: async () => {},
        logger: { log: () => {}, warn: () => {} },
      }),
      /Missing or empty Configuration\.RevisionId/
    );
    assert.equal(uploads, 0);
  }

  for (const badHandler of [undefined, 'monitor.handler', 'api.handler', 'index.other']) {
    const calls = [];
    await assert.rejects(
      () => updateLambdaCodeSafe({
        name: 'RailRelayMonitor',
        zipBuffer: Buffer.from('zip'),
        lambdaClient: {
          async send(cmd) {
            calls.push(cmd.constructor.name);
            if (cmd.constructor.name === 'GetFunctionCommand') {
              return { Configuration: { Handler: badHandler, RevisionId: 'rev-1', State: 'Active', LastUpdateStatus: 'Successful' } };
            }
            return {};
          },
        },
        commands: FAKE_COMMANDS,
        waitActive: async () => {},
        waitUpdated: async () => {},
        logger: { log: () => {}, warn: () => {} },
      }),
      /Handler mismatch/
    );
    assert.deepEqual(calls, ['GetFunctionCommand']);
  }
});

test('updateLambdaCodeSafe reports submitted upload when post-upload updatedWait fails and preserves cause', async () => {
  const timeoutErr = Object.assign(new Error('Waiter timed out after 120s'), { name: 'TimeoutError' });
  let uploads = 0;

  await assert.rejects(
    () => updateLambdaCodeSafe({
      name: 'RailRelayApi',
      zipBuffer: Buffer.from('zip-api'),
      maxAttempts: 3,
      lambdaClient: {
        async send(cmd) {
          if (cmd.constructor.name === 'GetFunctionCommand') {
            return { Configuration: { Handler: 'index.handler', RevisionId: 'rev-1', State: 'Active', LastUpdateStatus: 'Successful' } };
          }
          if (cmd.constructor.name === 'UpdateFunctionCodeCommand') {
            uploads += 1;
            return { Version: '12', RevisionId: 'rev-2' };
          }
          return {};
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async opts => {
        assert.equal(opts.maxWaitTime, 120);
        throw timeoutErr;
      },
      logger: { log: () => {}, warn: () => {} },
    }),
    err => {
      assert.match(err.message, /Code update was submitted/);
      assert.match(err.message, /version: 12/);
      assert.match(err.message, /revision: rev-2/);
      assert.match(err.message, /final completion was not confirmed/);
      assert.equal(err.cause, timeoutErr);
      return true;
    }
  );
  assert.equal(uploads, 1);
});

test('runPairedCodeUpdate reports partial failure with skew warning and rerun guidance, and preserves cause', async () => {
  const apiErr = Object.assign(new Error('Access denied to API Lambda'), { name: 'AccessDeniedException' });

  await assert.rejects(
    () => runPairedCodeUpdate({
      argv: [],
      env: {},
      lambdaClient: {
        async send(cmd) {
          const fn = cmd.input.FunctionName;
          if (cmd.constructor.name === 'GetFunctionCommand') {
            return { Configuration: { Handler: 'index.handler', RevisionId: `${fn}-rev-1`, State: 'Active', LastUpdateStatus: 'Successful' } };
          }
          if (cmd.constructor.name === 'UpdateFunctionCodeCommand') {
            if (fn === 'RailRelayMonitor') return { Version: '4', RevisionId: 'mon-rev-2' };
            throw apiErr;
          }
          return {};
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
      buildBundle: ({ functionName }) => Buffer.from(`zip-${functionName}`),
      logger: { log: () => {}, warn: () => {} },
    }),
    err => {
      assert.match(err.message, /Partial paired Lambda code update failure/);
      assert.match(err.message, /Succeeded: RailRelayMonitor \(version: 4, revision: mon-rev-2\)/);
      assert.match(err.message, /Failed: RailRelayApi/);
      assert.match(err.message, /different code versions/);
      assert.match(err.message, /node aws\/update-api\.mjs/);
      assert.equal(err.cause, apiErr);
      return true;
    }
  );
});

test('runPairedCodeUpdate --api-only updates only API end-to-end and API-only failure omits skew warning', async () => {
  const built = [];
  const sent = [];
  const warns = [];

  const results = await runPairedCodeUpdate({
    argv: ['--api-only'],
    env: {},
    lambdaClient: {
      async send(cmd) {
        sent.push(`${cmd.constructor.name}:${cmd.input.FunctionName}`);
        if (cmd.constructor.name === 'GetFunctionCommand') {
          return { Configuration: { Handler: 'index.handler', RevisionId: 'api-rev-1', State: 'Active', LastUpdateStatus: 'Successful' } };
        }
        return { Version: '8', RevisionId: 'api-rev-2' };
      },
    },
    commands: FAKE_COMMANDS,
    waitActive: async () => {},
    waitUpdated: async () => {},
    buildBundle: ({ functionName }) => {
      built.push(functionName);
      return Buffer.from(`zip-${functionName}`);
    },
    logger: { log: () => {}, warn: (...args) => warns.push(args.join(' ')) },
  });

  assert.deepEqual(built, ['RailRelayApi']);
  assert.deepEqual(sent, ['GetFunctionCommand:RailRelayApi', 'UpdateFunctionCodeCommand:RailRelayApi']);
  assert.equal(results.length, 1);
  assert.equal(results[0].name, 'RailRelayApi');
  assert.equal(warns.length, 1);

  // API-only failure must NOT claim partial paired-update skew
  const apiFail = Object.assign(new Error('API upload failed'), { name: 'AccessDeniedException' });
  await assert.rejects(
    () => runPairedCodeUpdate({
      argv: ['--api-only'],
      env: {},
      lambdaClient: {
        async send(cmd) {
          if (cmd.constructor.name === 'GetFunctionCommand') {
            return { Configuration: { Handler: 'index.handler', RevisionId: 'api-rev-1', State: 'Active', LastUpdateStatus: 'Successful' } };
          }
          throw apiFail;
        },
      },
      commands: FAKE_COMMANDS,
      waitActive: async () => {},
      waitUpdated: async () => {},
      buildBundle: ({ functionName }) => Buffer.from(`zip-${functionName}`),
      logger: { log: () => {}, warn: () => {} },
    }),
    err => {
      assert.equal(err, apiFail);
      assert.doesNotMatch(err.message, /Partial paired|different code versions/);
      return true;
    }
  );
});

test('update-api rejects invalid maxAttempts and identical API/Monitor names in paired mode', async () => {
  for (const badMax of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3']) {
    await assert.rejects(
      () => updateLambdaCodeSafe({
        name: 'RailRelayApi',
        zipBuffer: Buffer.from('zip'),
        maxAttempts: badMax,
        lambdaClient: { async send() { return {}; } },
        commands: FAKE_COMMANDS,
        logger: { log: () => {}, warn: () => {} },
      }),
      /maxAttempts must be a positive finite integer/
    );
    await assert.rejects(
      () => runPairedCodeUpdate({
        argv: [],
        env: {},
        maxAttempts: badMax,
        lambdaClient: { async send() { return {}; } },
        commands: FAKE_COMMANDS,
        buildBundle: () => { throw new Error('Should not build with invalid maxAttempts'); },
        logger: { log: () => {}, warn: () => {} },
      }),
      /maxAttempts must be a positive finite integer/
    );
  }

  assert.throws(
    () => resolveUpdateTargets({
      argv: [],
      env: { MONITOR_LAMBDA_NAME: 'SameLambda', API_LAMBDA_NAME: 'SameLambda' },
      logger: { log: () => {}, warn: () => {} },
    }),
    /must be distinct in paired update mode/
  );

  // --api-only is unaffected since only one Lambda is targeted
  const warns = [];
  const apiOnlySame = resolveUpdateTargets({
    argv: ['--api-only'],
    env: { MONITOR_LAMBDA_NAME: 'SameLambda', API_LAMBDA_NAME: 'SameLambda' },
    logger: { log: () => {}, warn: (...args) => warns.push(args.join(' ')) },
  });
  assert.deepEqual(apiOnlySame.map(t => t.name), ['SameLambda']);
  assert.equal(warns.length, 1);
});

test('SNS_SMS_ENABLED=false with valid topic sends topic only and reports smsEnabled=false', async () => {
  const prevTopic = process.env.SNS_TOPIC_ARN;
  const prevSms = process.env.SNS_SMS_ENABLED;
  process.env.SNS_TOPIC_ARN = 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts';
  process.env.SNS_SMS_ENABLED = 'false';

  const published = [];
  const fakeSns = {
    async send(cmd) {
      published.push(cmd.input);
      return { MessageId: `msg-${published.length}` };
    },
  };

  try {
    const status = getAwsStatus();
    assert.equal(status.snsConfigured, true);
    assert.equal(status.snsTopicConfigured, true);
    assert.equal(status.smsEnabled, false);

    const notifier = createNotifier({ snsClient: fakeSns });
    assert.equal(notifier.configured, true);
    assert.equal(notifier.topicConfigured, true);
    assert.equal(notifier.smsEnabled, false);

    const res = await notifier.sendNotification({
      subject: 'Delay alert',
      message: 'Train delayed by 30m',
      phoneNumber: '+919876543210',
    });
    assert.equal(res.sent, true);
    assert.deepEqual(res.channels, ['topic']);
    assert.equal(published.length, 1);
    assert.equal(published[0].TopicArn, process.env.SNS_TOPIC_ARN);
    assert.equal(published[0].PhoneNumber, undefined);
  } finally {
    if (prevTopic === undefined) delete process.env.SNS_TOPIC_ARN; else process.env.SNS_TOPIC_ARN = prevTopic;
    if (prevSms === undefined) delete process.env.SNS_SMS_ENABLED; else process.env.SNS_SMS_ENABLED = prevSms;
  }
});

test('SNS_SMS_ENABLED=true with valid topic sends both SMS and topic and reports smsEnabled=true', async () => {
  const prevTopic = process.env.SNS_TOPIC_ARN;
  const prevSms = process.env.SNS_SMS_ENABLED;
  process.env.SNS_TOPIC_ARN = 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts';
  process.env.SNS_SMS_ENABLED = 'true';

  const published = [];
  const fakeSns = {
    async send(cmd) {
      published.push(cmd.input);
      return { MessageId: `msg-${published.length}` };
    },
  };

  try {
    const status = getAwsStatus();
    assert.equal(status.snsConfigured, true);
    assert.equal(status.snsTopicConfigured, true);
    assert.equal(status.smsEnabled, true);

    const notifier = createNotifier({ snsClient: fakeSns });
    assert.equal(notifier.smsEnabled, true);

    const res = await notifier.sendNotification({
      subject: 'Delay alert',
      message: 'Train delayed by 30m',
      phoneNumber: '+919876543210',
    });
    assert.equal(res.sent, true);
    assert.deepEqual(res.channels, ['sms', 'topic']);
    assert.equal(published.length, 2);
    assert.equal(published[0].PhoneNumber, '+919876543210');
    assert.equal(published[1].TopicArn, process.env.SNS_TOPIC_ARN);
  } finally {
    if (prevTopic === undefined) delete process.env.SNS_TOPIC_ARN; else process.env.SNS_TOPIC_ARN = prevTopic;
    if (prevSms === undefined) delete process.env.SNS_SMS_ENABLED; else process.env.SNS_SMS_ENABLED = prevSms;
  }
});

test('missing SNS_SMS_ENABLED with valid topic does not enable SMS', async () => {
  const prevTopic = process.env.SNS_TOPIC_ARN;
  const prevSms = process.env.SNS_SMS_ENABLED;
  process.env.SNS_TOPIC_ARN = 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts';
  delete process.env.SNS_SMS_ENABLED;

  const published = [];
  const fakeSns = {
    async send(cmd) {
      published.push(cmd.input);
      return { MessageId: `msg-${published.length}` };
    },
  };

  try {
    const status = getAwsStatus();
    assert.equal(status.snsConfigured, true);
    assert.equal(status.snsTopicConfigured, true);
    assert.equal(status.smsEnabled, false);

    const notifier = createNotifier({ snsClient: fakeSns });
    const res = await notifier.sendNotification({
      subject: 'Delay alert',
      message: 'Train delayed by 30m',
      phoneNumber: '+919876543210',
    });
    assert.equal(res.sent, true);
    assert.deepEqual(res.channels, ['topic']);
    assert.equal(published.length, 1);
    assert.equal(published[0].PhoneNumber, undefined);
  } finally {
    if (prevTopic === undefined) delete process.env.SNS_TOPIC_ARN; else process.env.SNS_TOPIC_ARN = prevTopic;
    if (prevSms === undefined) delete process.env.SNS_SMS_ENABLED; else process.env.SNS_SMS_ENABLED = prevSms;
  }
});

test('missing SNS_TOPIC_ARN separates SMS status and respects SNS_SMS_ENABLED', async () => {
  const prevTopic = process.env.SNS_TOPIC_ARN;
  const prevSms = process.env.SNS_SMS_ENABLED;
  delete process.env.SNS_TOPIC_ARN;

  const published = [];
  const fakeSns = {
    async send(cmd) {
      published.push(cmd.input);
      return { MessageId: `msg-${published.length}` };
    },
  };

  try {
    // Subcase A: missing both
    delete process.env.SNS_SMS_ENABLED;
    let status = getAwsStatus();
    assert.equal(status.snsConfigured, false);
    assert.equal(status.snsTopicConfigured, false);
    assert.equal(status.smsEnabled, false);

    let notifier = createNotifier({ snsClient: fakeSns });
    assert.equal(notifier.configured, false);
    let res = await notifier.sendNotification({ message: 'Test', phoneNumber: '+919876543210' });
    assert.equal(res.sent, false);
    assert.deepEqual(res.channels, []);
    assert.match(res.skippedReason, /SMS delivery is disabled/);
    assert.equal(published.length, 0);

    // Subcase B: SNS_SMS_ENABLED=true without topic
    process.env.SNS_SMS_ENABLED = 'true';
    status = getAwsStatus();
    assert.equal(status.snsConfigured, true);
    assert.equal(status.snsTopicConfigured, false);
    assert.equal(status.smsEnabled, true);

    notifier = createNotifier({ snsClient: fakeSns });
    assert.equal(notifier.configured, true);
    assert.equal(notifier.topicConfigured, false);
    assert.equal(notifier.smsEnabled, true);

    res = await notifier.sendNotification({ message: 'SMS only', phoneNumber: '+919876543210' });
    assert.equal(res.sent, true);
    assert.deepEqual(res.channels, ['sms']);
    assert.equal(published.length, 1);
    assert.equal(published[0].PhoneNumber, '+919876543210');
  } finally {
    if (prevTopic === undefined) delete process.env.SNS_TOPIC_ARN; else process.env.SNS_TOPIC_ARN = prevTopic;
    if (prevSms === undefined) delete process.env.SNS_SMS_ENABLED; else process.env.SNS_SMS_ENABLED = prevSms;
  }
});

test('API Gateway stage reconciliation overwrites route throttles and preserves unrelated settings', async () => {
  const stages = [{
    StageName: '$default',
    AutoDeploy: true,
    DefaultRouteSettings: { DetailedMetricsEnabled: true, ThrottlingRateLimit: 100, ThrottlingBurstLimit: 200 },
    RouteSettings: {
      'GET /health': { DetailedMetricsEnabled: true, ThrottlingRateLimit: 500, ThrottlingBurstLimit: 900 },
      'POST /items': { LoggingLevel: 'INFO', ThrottlingRateLimit: 3, ThrottlingBurstLimit: 5 },
    },
  }, { StageName: 'prod', DefaultRouteSettings: { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 4 } }];
  const fixture = makeApiGatewayHarness({ stages });
  let permissionCalls = 0;

  await ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
    gateway: fixture.gateway,
    commands: API_GATEWAY_COMMANDS,
    addLambdaPermission: async () => { permissionCalls += 1; },
  });

  const stageUpdate = fixture.calls.find(call => call.name === 'UpdateStageCommand');
  assert.ok(stageUpdate);
  assert.deepEqual(stageUpdate.input.DefaultRouteSettings, {
    DetailedMetricsEnabled: true,
    ThrottlingRateLimit: API_THROTTLE_POLICY.rateLimit,
    ThrottlingBurstLimit: API_THROTTLE_POLICY.burstLimit,
  });
  assert.deepEqual(stageUpdate.input.RouteSettings, {
    'GET /health': { DetailedMetricsEnabled: true, ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    'POST /items': { LoggingLevel: 'INFO', ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
  });
  assert.equal(stages[1].DefaultRouteSettings.ThrottlingRateLimit, 2, 'other stages are preserved');
  assert.equal(permissionCalls, 1);
});

test('API Gateway throttle reconciliation is idempotent after repairing a noncompliant stage', async () => {
  const fixture = makeApiGatewayHarness({ stages: [{
    StageName: '$default',
    AutoDeploy: true,
    DefaultRouteSettings: { DetailedMetricsEnabled: true, ThrottlingRateLimit: 100, ThrottlingBurstLimit: 200 },
    RouteSettings: {
      'GET /health': { DetailedMetricsEnabled: true, ThrottlingRateLimit: 500, ThrottlingBurstLimit: 900 },
      'POST /items': { LoggingLevel: 'INFO', ThrottlingRateLimit: 3, ThrottlingBurstLimit: 5 },
    },
  }] });
  const options = {
    gateway: fixture.gateway,
    commands: API_GATEWAY_COMMANDS,
    addLambdaPermission: async () => {},
  };

  await ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', options);

  assert.equal(fixture.stages[0].DefaultRouteSettings.ThrottlingRateLimit, 20);
  assert.equal(fixture.stages[0].DefaultRouteSettings.ThrottlingBurstLimit, 40);
  assert.deepEqual(fixture.stages[0].RouteSettings, {
    'GET /health': { DetailedMetricsEnabled: true, ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    'POST /items': { LoggingLevel: 'INFO', ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
  });

  await ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', options);

  assert.equal(fixture.calls.filter(call => call.name === 'UpdateStageCommand').length, 1);
  assert.deepEqual(fixture.stages[0].DefaultRouteSettings, {
    DetailedMetricsEnabled: true,
    ThrottlingRateLimit: 20,
    ThrottlingBurstLimit: 40,
  });
  assert.deepEqual(fixture.stages[0].RouteSettings, {
    'GET /health': { DetailedMetricsEnabled: true, ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    'POST /items': { LoggingLevel: 'INFO', ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
  });
});

test('API Gateway creates a throttled auto-deploy default stage when missing', async () => {
  const fixture = makeApiGatewayHarness({ stages: [] });
  await ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
    gateway: fixture.gateway,
    commands: API_GATEWAY_COMMANDS,
    addLambdaPermission: async () => {},
  });

  const stageCreate = fixture.calls.find(call => call.name === 'CreateStageCommand');
  assert.ok(stageCreate);
  assert.equal(stageCreate.input.AutoDeploy, true);
  assert.equal(stageCreate.input.DefaultRouteSettings.ThrottlingRateLimit, 20);
  assert.equal(stageCreate.input.DefaultRouteSettings.ThrottlingBurstLimit, 40);
  assert.equal(fixture.calls.some(call => call.name === 'UpdateStageCommand'), false);
});

test('API Gateway stage reconciliation is idempotent across repeated deployments', async () => {
  const fixture = makeApiGatewayHarness({ stages: [{
    StageName: '$default',
    AutoDeploy: true,
    DefaultRouteSettings: { DetailedMetricsEnabled: true, ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    RouteSettings: { 'GET /health': { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40, DetailedMetricsEnabled: true } },
  }] });
  const options = {
    gateway: fixture.gateway,
    commands: API_GATEWAY_COMMANDS,
    addLambdaPermission: async () => {},
  };

  await ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', options);
  await ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', options);
  assert.equal(fixture.calls.filter(call => call.name === 'CreateStageCommand').length, 0);
  assert.equal(fixture.calls.filter(call => call.name === 'UpdateStageCommand').length, 0);
  assert.equal(fixture.stages.length, 1);
});

test('SAM default API throttles match the deploy-script stage policy', () => {
  const template = readFileSync(new URL('../aws/template.yaml', import.meta.url), 'utf8');
  assert.match(template, /Globals:\s*\n\s*HttpApi:\s*\n\s*DefaultRouteSettings:\s*\n\s*ThrottlingRateLimit:\s*20\s*\n\s*ThrottlingBurstLimit:\s*40/);
  assert.deepEqual(API_THROTTLE_POLICY, { rateLimit: 20, burstLimit: 40 });
});

test('SAM template does not reference the removed RailRadar API key', () => {
  const template = readFileSync(new URL('../aws/template.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(template, /RailRadarApiKey|RAILRADAR_API_KEY/);
});

test('API Gateway stage update failure stops later gateway mutations and reports prior Lambda updates', async () => {
  const fixture = makeApiGatewayHarness({
    stages: [{ StageName: '$default', DefaultRouteSettings: { ThrottlingRateLimit: 99, ThrottlingBurstLimit: 99 } }],
    fail: { name: 'UpdateStageCommand', error: Object.assign(new Error('stage update denied'), { name: 'AccessDeniedException' }) },
  });
  let permissionCalls = 0;

  await assert.rejects(
    () => ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
      gateway: fixture.gateway,
      commands: API_GATEWAY_COMMANDS,
      addLambdaPermission: async () => { permissionCalls += 1; },
    }),
    error => /no API integration, route, or Lambda permission updates were attempted/.test(error.message) &&
      /Earlier deployment steps or API creation may already have completed/.test(error.message) &&
      error.cause?.name === 'AccessDeniedException'
  );
  assert.deepEqual(fixture.calls.map(call => call.name), ['GetApisCommand', 'GetStagesCommand', 'UpdateStageCommand']);
  assert.equal(permissionCalls, 0);
});

test('API Gateway managed default stage is rejected before update or later setup', async () => {
  const fixture = makeApiGatewayHarness({ stages: [{
    StageName: '$default',
    ApiGatewayManaged: true,
    DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
  }] });

  await assert.rejects(
    () => ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
      gateway: fixture.gateway,
      commands: API_GATEWAY_COMMANDS,
      addLambdaPermission: async () => assert.fail('Lambda permission setup must not run'),
    }),
    error => /stage is managed by API Gateway and cannot be modified/.test(error.message) &&
      /service that created the managed stage/.test(error.message)
  );
  assert.deepEqual(fixture.calls.map(call => call.name), ['GetApisCommand', 'GetStagesCommand']);
  assert.equal(fixture.calls.some(call => call.name === 'UpdateStageCommand'), false);
  assert.equal(fixture.calls.some(call => call.name === 'GetIntegrationsCommand'), false);
  assert.equal(fixture.calls.some(call => call.name === 'GetRoutesCommand'), false);
});

test('API Gateway default stage creation failure stops later setup and preserves its cause', async () => {
  const fixture = makeApiGatewayHarness({
    stages: [],
    fail: { name: 'CreateStageCommand', error: Object.assign(new Error('stage create denied'), { name: 'AccessDeniedException' }) },
  });

  await assert.rejects(
    () => ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
      gateway: fixture.gateway,
      commands: API_GATEWAY_COMMANDS,
      addLambdaPermission: async () => assert.fail('Lambda permission setup must not run'),
    }),
    error => /Failed to create API Gateway \$default stage throttling/.test(error.message) &&
      /no API integration, route, or Lambda permission updates were attempted/.test(error.message) &&
      error.cause?.name === 'AccessDeniedException' &&
      error.cause?.message === 'stage create denied'
  );
  assert.deepEqual(fixture.calls.map(call => call.name), ['GetApisCommand', 'GetStagesCommand', 'CreateStageCommand']);
  assert.equal(fixture.calls.some(call => call.name === 'GetIntegrationsCommand'), false);
  assert.equal(fixture.calls.some(call => call.name === 'GetRoutesCommand'), false);
});

test('API Gateway stage discovery failure reports partial deployment context and stops setup', async () => {
  const discoveryError = Object.assign(new Error('stage read denied'), { name: 'AccessDeniedException' });
  const fixture = makeApiGatewayHarness({
    fail: { name: 'GetStagesCommand', error: discoveryError },
  });

  await assert.rejects(
    () => ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
      gateway: fixture.gateway,
      commands: API_GATEWAY_COMMANDS,
      addLambdaPermission: async () => assert.fail('Lambda permission setup must not run'),
    }),
    error => /Failed to retrieve API Gateway stages/.test(error.message) &&
      /no stage reconciliation or API integration, route, or Lambda permission setup was attempted/.test(error.message) &&
      /Earlier deployment steps, including Lambda and EventBridge updates, or API creation may already have completed/.test(error.message) &&
      /were not rolled back/.test(error.message) &&
      error.cause === discoveryError
  );
  assert.deepEqual(fixture.calls.map(call => call.name), ['GetApisCommand', 'GetStagesCommand']);
  assert.equal(fixture.calls.some(call => call.name === 'CreateStageCommand'), false);
  assert.equal(fixture.calls.some(call => call.name === 'GetIntegrationsCommand'), false);
  assert.equal(fixture.calls.some(call => call.name === 'GetRoutesCommand'), false);
});

test('API Gateway partial failure after stage reconciliation does not continue to route or permission changes', async () => {
  const fixture = makeApiGatewayHarness({
    stages: [{ StageName: '$default', DefaultRouteSettings: { ThrottlingRateLimit: 99, ThrottlingBurstLimit: 99 } }],
    integrations: [],
    fail: { name: 'CreateIntegrationCommand', error: Object.assign(new Error('integration create failed'), { name: 'ConflictException' }) },
  });
  let permissionCalls = 0;

  await assert.rejects(
    () => ensureHttpApi('arn:aws:lambda:region:account:function:RailRelayApi', '123456789012', {
      gateway: fixture.gateway,
      commands: API_GATEWAY_COMMANDS,
      addLambdaPermission: async () => { permissionCalls += 1; },
    }),
    error => /after its \$default throttle settings were reconciled/.test(error.message) &&
      error.cause?.message === 'integration create failed'
  );
  assert.deepEqual(fixture.calls.map(call => call.name), [
    'GetApisCommand', 'GetStagesCommand', 'UpdateStageCommand', 'GetIntegrationsCommand', 'CreateIntegrationCommand',
  ]);
  assert.equal(fixture.stages[0].DefaultRouteSettings.ThrottlingRateLimit, 20, 'throttle reconciliation remains applied');
  assert.equal(fixture.calls.some(call => call.name === 'GetRoutesCommand'), false);
  assert.equal(permissionCalls, 0);
});

test('SAM template and deploy.mjs default SNS_SMS_ENABLED to false with explicit opt-in', () => {
  const template = readFileSync(new URL('../aws/template.yaml', import.meta.url), 'utf8');
  assert.match(template, /SnsSmsEnabled:\s*\n\s*Type:\s*String\s*\n\s*Default:\s*'false'/);
  assert.match(template, /AllowedValues:\s*\n\s*-\s*'true'\s*\n\s*-\s*'false'/);
  assert.match(template, /SNS_SMS_ENABLED:\s*!Ref\s+SnsSmsEnabled/);
  assert.doesNotMatch(template, /SNS_SMS_ENABLED:\s*'true'/);

  const deployScript = readFileSync(new URL('../aws/deploy.mjs', import.meta.url), 'utf8');
  assert.match(deployScript, /const commonDefaults = \{\s*\n\s*SNS_SMS_ENABLED:\s*'false'\s*\n\s*\};/);
  assert.doesNotMatch(deployScript, /const commonDefaults = \{\s*\n\s*SNS_SMS_ENABLED:\s*'true'/);

  const prevSms = process.env.SNS_SMS_ENABLED;
  try {
    for (const val of [undefined, '', 'false', '1', 'yes', 'TRUE']) {
      if (val === undefined) delete process.env.SNS_SMS_ENABLED;
      else process.env.SNS_SMS_ENABLED = val;
      assert.equal(getAwsStatus().smsEnabled, false, `getAwsStatus should disable SMS for ${String(val)}`);
      assert.equal(createNotifier({ snsClient: { async send() { return {}; } } }).smsEnabled, false, `createNotifier should disable SMS for ${String(val)}`);
    }
  } finally {
    if (prevSms === undefined) delete process.env.SNS_SMS_ENABLED;
    else process.env.SNS_SMS_ENABLED = prevSms;
  }
});

test('per-function IAM policies separate roles, scope DynamoDB and logs, and gate SMS publishing', () => {
  const args = { accountId: '123456789012', policyTopicArn: 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts' };
  const api = buildLambdaRolePolicy({ ...args, functionRole: 'api' });
  const monitor = buildLambdaRolePolicy({ ...args, functionRole: 'monitor' });
  const tableArn = 'arn:aws:dynamodb:ap-south-1:123456789012:table/RailRelayTable';

  for (const [policy, functionName] of [[api, 'RailRelayApi'], [monitor, 'RailRelayMonitor']]) {
    const actions = policy.Statement.flatMap(statement => statement.Action);
    assert.equal(actions.includes('dynamodb:Scan'), false);
    assert.equal(actions.includes('dynamodb:GetRecords'), false);
    assert.ok(policy.Statement.some(statement => statement.Action.includes('dynamodb:Query') && statement.Resource.includes(`${tableArn}/index/GSI1`)));
    assert.equal(policy.Statement.some(statement => statement.Resource.some(resource => resource.includes('/index/*'))), false);
    const streamStatement = policy.Statement.find(statement => statement.Action.includes('logs:PutLogEvents'));
    assert.deepEqual(streamStatement.Action, ['logs:CreateLogStream', 'logs:PutLogEvents']);
    const expectedLogGroupArn = `arn:aws:logs:ap-south-1:123456789012:log-group:/aws/lambda/${functionName}`;
    assert.deepEqual(streamStatement.Resource, [`${expectedLogGroupArn}:*`]);
    assert.ok(policy.Statement.some(statement => statement.Action.includes('logs:CreateLogGroup') && statement.Resource[0] === expectedLogGroupArn));
  }
  assert.equal(api.Statement.some(s => s.Action.includes('sns:Publish') && s.Resource.includes('*')), false);
  assert.equal(monitor.Statement.some(s => s.Action.includes('sns:Publish') && s.Resource.includes('*')), false);
  const apiSms = buildLambdaRolePolicy({ ...args, functionRole: 'api', smsEnabled: true }).Statement.find(s => s.Resource === '*');
  const monitorSms = buildLambdaRolePolicy({ ...args, functionRole: 'monitor', smsEnabled: true }).Statement.find(s => s.Resource === '*');
  for (const statement of [apiSms, monitorSms]) {
    assert.deepEqual(statement.Action, ['sns:Publish']);
    assert.deepEqual(statement.Condition, { StringEquals: { 'sns:Protocol': 'sms' } });
  }

  const apiTopicStatement = api.Statement.find(s => s.Action.includes('sns:Publish') && s.Resource[0] === args.policyTopicArn);
  assert.ok(apiTopicStatement, 'API must retain topic publishing for POST /api/monitor/run');
  assert.ok(api.Statement.some(s => s.Action.includes('dynamodb:Query') && s.Resource.includes(`${tableArn}/index/GSI1`)));
});

test('SAM assigns separate least-privilege roles and keeps API-only variables off MonitorFunction', () => {
  const template = readFileSync(new URL('../aws/template.yaml', import.meta.url), 'utf8');
  const deployScript = readFileSync(new URL('../aws/deploy.mjs', import.meta.url), 'utf8');
  assert.match(template, /MonitorScheduleExpression:[\s\S]*?Default: 'rate\(5 minutes\)'/);
  assert.match(deployScript, /MONITOR_SCHEDULE \|\| 'rate\(5 minutes\)'/);
  assert.match(template, /RailRelayApiRole:\s*\n\s*Type: AWS::IAM::Role/);
  assert.match(template, /RailRelayMonitorRole:\s*\n\s*Type: AWS::IAM::Role/);
  assert.match(template, /MonitorFunction:[\s\S]*?Role: !GetAtt RailRelayMonitorRole\.Arn/);
  assert.match(template, /ApiFunction:[\s\S]*?Role: !GetAtt RailRelayApiRole\.Arn/);
  assert.match(template, /MonitorFunction:[\s\S]*?FunctionName: RailRelayMonitor/);
  assert.match(template, /ApiFunction:[\s\S]*?FunctionName: RailRelayApi/);
  assert.match(template, /log-group:\/aws\/lambda\/RailRelayMonitor'/);
  assert.match(template, /log-group:\/aws\/lambda\/RailRelayMonitor:\*'/);
  assert.match(template, /log-group:\/aws\/lambda\/RailRelayApi'/);
  assert.match(template, /log-group:\/aws\/lambda\/RailRelayApi:\*'/);
  assert.doesNotMatch(template, /dynamodb:Scan|index\/\*/);
  assert.match(template, /SNS_SMS_ENABLED: !Ref SnsSmsEnabled/);
  assert.match(template, /SmsEnabled: !Equals \[!Ref SnsSmsEnabled, 'true'\]/);
  assert.match(template, /sns:Protocol:\s*sms/);
  assert.match(template, /GEMINI_API_KEY: !Ref GeminiApiKey/);
  assert.match(template, /CORS_ORIGINS: !Ref CorsOrigins/);
  const monitorStart = template.indexOf('  MonitorFunction:');
  const apiStart = template.indexOf('  ApiFunction:');
  const monitorSection = template.slice(monitorStart, apiStart);
  assert.doesNotMatch(monitorSection, /DEVICE_SECRET_PEPPER|MONITOR_TRIGGER_SECRET|GEMINI_API_KEY|CORS_ORIGINS/);
  assert.match(template, /Action: logs:CreateLogGroup/);
  assert.match(template, /Action: \[logs:CreateLogStream, logs:PutLogEvents\]/);
  assert.doesNotMatch(template, /AWSLambdaBasicExecutionRole|DynamoDBCrudPolicy/);
});

test('SAM template uses esbuild bundling and .npmignore excludes secrets and mobile projects', () => {
  const template = readFileSync(new URL('../aws/template.yaml', import.meta.url), 'utf8');
  assert.match(template, /Handler:\s*monitor\.handler/);
  assert.match(template, /Handler:\s*api\.handler/);
  assert.equal((template.match(/BuildMethod:\s*esbuild/g) || []).length, 2);
  assert.equal((template.match(/Format:\s*cjs/g) || []).length, 2);
  assert.equal((template.match(/\.js=\.cjs/g) || []).length, 2);
  assert.match(template, /EntryPoints:\s*\n\s*-\s*aws\/monitor\.mjs/);
  assert.match(template, /EntryPoints:\s*\n\s*-\s*aws\/api\.mjs/);

  assert.equal(existsSync(new URL('../.samignore', import.meta.url)), false);
  const npmignore = readFileSync(new URL('../.npmignore', import.meta.url), 'utf8');
  for (const required of ['.git/', '.env', '.env.*', 'android/', 'ios/', 'dist/', 'google-services.json']) {
    assert.ok(npmignore.includes(required), `.npmignore should exclude ${required}`);
  }
  assert.equal(/^ui\/?\s*$/m.test(npmignore), false, '.npmignore must not exclude ui/domain/journey.js');
  assert.equal(/^ui\/domain\/?/m.test(npmignore), false, '.npmignore must not exclude ui/domain/');
});

test('SAM template and deploy.mjs configure NODE_ENV=production for AWS Lambdas', () => {
  const template = readFileSync(new URL('../aws/template.yaml', import.meta.url), 'utf8');
  assert.match(template, /Globals:[\s\S]*?Environment:[\s\S]*?Variables:[\s\S]*?NODE_ENV:\s*'production'/);

  const deployScript = readFileSync(new URL('../aws/deploy.mjs', import.meta.url), 'utf8');
  assert.match(deployScript, /const monitorEnv = \{[\s\S]*?NODE_ENV:\s*'production'/);
  assert.match(deployScript, /const apiEnv = \{\s*\n\s*\.\.\.monitorEnv,/);
});
