import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRetryableLambdaConflictError } from './deploy.mjs';

export const EXPECTED_LAMBDA_HANDLER = 'index.handler';
export const DEFAULT_WAITER_MAX_WAIT_SECONDS = 120;
export const BUILD_TIMEOUT_MS = 120_000;
export const VALIDATE_TIMEOUT_MS = 30_000;
export const ZIP_TIMEOUT_MS = 30_000;

function assertPositiveFiniteInteger(value, label = 'maxAttempts') {
 if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
  throw new Error(`${label} must be a positive finite integer (received ${String(value)}).`);
 }
 return value;
}

/**
 * Safe paired Lambda code-only updater (keeps existing `aws/update-api.mjs` filename for compatibility).
 *
 * Behavior:
 * - Default: builds, validates, and updates BOTH `RailRelayMonitor` and `RailRelayApi`
 *   (overridable via `MONITOR_LAMBDA_NAME` and `API_LAMBDA_NAME`) so shared modules
 *   (`backend/aws.js`, `backend/fcm.js`, `backend/ntes.js`, `backend/stations.js`, `ui/domain/journey.js`,
 *   and `aws/monitor.mjs`) never drift out of sync.
 * - Pass the exact flag `--api-only` to update only the API Lambda (prints a skew warning).
 * - Bundles and validates ALL target handlers before performing any AWS upload.
 * - Verifies `existing.Configuration.Handler === 'index.handler'` and requires a non-empty
 *   `Configuration.RevisionId` before calling `UpdateFunctionCodeCommand`.
 * - Uses bounded waiters (`maxWaitTime: 120`) and bounded re-fetch retries on
 *   `PreconditionFailedException` and in-progress/pending `ResourceConflictException`.
 * - Reports partial paired-update failures clearly with skew warning and safe rerun guidance.
 * - Code-only: never calls UpdateFunctionConfigurationCommand, never modifies env vars,
 *   and never invokes RailRelayMonitor.
 */
export function isApiOnlyMode(argv = []) {
 return Array.isArray(argv) && argv.includes('--api-only');
}

export function resolveUpdateTargets({ argv = [], env = process.env, logger = console } = {}) {
 const monitorName = env.MONITOR_LAMBDA_NAME || 'RailRelayMonitor';
 const apiName = env.API_LAMBDA_NAME || 'RailRelayApi';
 const apiTarget = { role: 'api', name: apiName, entry: 'aws/api.mjs' };

 if (isApiOnlyMode(argv)) {
  logger.warn(
   `Warning: --api-only was supplied; updating only ${apiName}. ${monitorName} shares backend/aws.js, backend/fcm.js, backend/ntes.js, backend/stations.js, ui/domain/journey.js, and aws/monitor.mjs, so API and Monitor may run incompatible code until both are updated.`
  );
  return [apiTarget];
 }

 if (monitorName === apiName) {
  throw new Error(
   `MONITOR_LAMBDA_NAME and API_LAMBDA_NAME must be distinct in paired update mode (both resolved to "${monitorName}").`
  );
 }

 return [
  { role: 'monitor', name: monitorName, entry: 'aws/monitor.mjs' },
  apiTarget
 ];
}

export function buildAndValidateBundle({ entryFile, functionName, workDir, name }) {
 const outputFile = path.join(workDir, `${name}-index.cjs`);
 const zipFile = path.join(workDir, `${name}.zip`);
 const esbuildBin = path.resolve('node_modules/.bin/esbuild');

 execFileSync(
  esbuildBin,
  [
   path.resolve(entryFile),
   '--bundle',
   '--platform=node',
   '--target=node22',
   '--format=cjs',
   `--outfile=${outputFile}`
  ],
  { stdio: 'inherit', timeout: BUILD_TIMEOUT_MS }
 );

 // Minimal validation environment: never spread process.env into the subprocess.
 execFileSync(
  process.execPath,
  [
   '-e',
   `const m = require(${JSON.stringify(outputFile)}); if (typeof m.handler !== 'function') throw new Error(${JSON.stringify(`${functionName} handler export is missing`)});`
  ],
  {
   stdio: 'inherit',
   timeout: VALIDATE_TIMEOUT_MS,
   env: { AWS_LAMBDA_FUNCTION_NAME: functionName }
  }
 );

 execFileSync(
  'python3',
  [
   '-c',
   'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED); z.write(sys.argv[2], "index.cjs"); z.close()',
   zipFile,
   outputFile
  ],
  { stdio: 'inherit', timeout: ZIP_TIMEOUT_MS }
 );

 return readFileSync(zipFile);
}

export function buildAllTargets({ targets, workDir, buildBundle = buildAndValidateBundle }) {
 return targets.map(target => ({
  ...target,
  zipBuffer: buildBundle({
   entryFile: target.entry,
   functionName: target.name,
   workDir,
   name: target.role
  })
 }));
}

export async function updateLambdaCodeSafe({
 name,
 zipBuffer,
 lambdaClient,
 commands = null,
 waitActive = null,
 waitUpdated = null,
 maxAttempts = 3,
 logger = console
}) {
 assertPositiveFiniteInteger(maxAttempts, 'maxAttempts');

 const sdk = commands || (await import('@aws-sdk/client-lambda'));
 const { GetFunctionCommand, UpdateFunctionCodeCommand } = sdk;
 const activeWait = waitActive || sdk.waitUntilFunctionActiveV2;
 const updatedWait = waitUpdated || sdk.waitUntilFunctionUpdatedV2;

 let lastConflictError = null;
 for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  let existing;
  try {
   existing = await lambdaClient.send(new GetFunctionCommand({ FunctionName: name }));
  } catch (e) {
   throw new Error(
    `${name}: Failed to retrieve Lambda configuration (${e.name || 'Error'}: ${e.message}). Aborting code update safely.`,
    { cause: e }
   );
  }
  if (!existing?.Configuration) {
   throw new Error(`${name}: GetFunctionCommand returned no Configuration. Aborting code update safely.`);
  }

  const actualHandler = existing.Configuration.Handler;
  if (actualHandler !== EXPECTED_LAMBDA_HANDLER) {
   throw new Error(
    `${name}: Handler mismatch — expected "${EXPECTED_LAMBDA_HANDLER}" for index.cjs bundle, found ${JSON.stringify(actualHandler ?? null)}. Aborting code update safely without modifying Lambda configuration.`
   );
  }

  if (existing.Configuration.State === 'Pending') {
   await activeWait({ client: lambdaClient, maxWaitTime: DEFAULT_WAITER_MAX_WAIT_SECONDS }, { FunctionName: name });
   continue;
  }
  if (existing.Configuration.LastUpdateStatus === 'InProgress') {
   await updatedWait({ client: lambdaClient, maxWaitTime: DEFAULT_WAITER_MAX_WAIT_SECONDS }, { FunctionName: name });
   continue;
  }

  const revisionId = existing.Configuration.RevisionId;
  if (typeof revisionId !== 'string' || revisionId.trim() === '') {
   throw new Error(
    `${name}: Missing or empty Configuration.RevisionId. Refusing to call UpdateFunctionCodeCommand without optimistic locking.`
   );
  }

  let result;
  try {
   result = await lambdaClient.send(new UpdateFunctionCodeCommand({
    FunctionName: name,
    ZipFile: zipBuffer,
    RevisionId: revisionId
   }));
  } catch (err) {
   if (!isRetryableLambdaConflictError(err)) throw err;
   lastConflictError = err;
   if (attempt === maxAttempts) {
    throw new Error(
     `${name}: Aborted code update after ${maxAttempts} attempt(s) due to concurrent update or revision conflict (${err.name}: ${err.message}).`,
     { cause: err }
    );
   }
   logger.warn(`${name}: ${err.name} on attempt ${attempt}/${maxAttempts}; waiting and re-fetching latest RevisionId before retry...`);
   await updatedWait({ client: lambdaClient, maxWaitTime: DEFAULT_WAITER_MAX_WAIT_SECONDS }, { FunctionName: name });
   continue;
  }

  const uploadedVersion = result?.Version || 'unpublished latest';
  const uploadedRevisionId = result?.RevisionId || revisionId;
  try {
   await updatedWait({ client: lambdaClient, maxWaitTime: DEFAULT_WAITER_MAX_WAIT_SECONDS }, { FunctionName: name });
  } catch (waitErr) {
   throw new Error(
    `${name}: Code update was submitted (version: ${uploadedVersion}, revision: ${uploadedRevisionId}), but final completion was not confirmed (${waitErr.name || 'Error'}: ${waitErr.message}). Check Lambda status before assuming failure; rerunning is safe.`,
    { cause: waitErr }
   );
  }

  logger.log(`Updated ${name}: ${uploadedVersion}`);
  return { name, version: uploadedVersion, revisionId: uploadedRevisionId };
 }

 throw new Error(
  `${name}: Aborted code update after ${maxAttempts} attempt(s)${lastConflictError ? ` (${lastConflictError.name}: ${lastConflictError.message})` : ''}.`,
  lastConflictError ? { cause: lastConflictError } : undefined
 );
}

export async function runPairedCodeUpdate({
 argv = [],
 env = process.env,
 region = env.AWS_REGION || 'ap-south-1',
 lambdaClient = null,
 commands = null,
 waitActive = null,
 waitUpdated = null,
 buildBundle = buildAndValidateBundle,
 maxAttempts = 3,
 logger = console
} = {}) {
 assertPositiveFiniteInteger(maxAttempts, 'maxAttempts');
 const apiOnly = isApiOnlyMode(argv);
 const targets = resolveUpdateTargets({ argv, env, logger });
 const isPaired = !apiOnly && targets.length > 1;
 const workDir = mkdtempSync(path.join(tmpdir(), 'railrelay-lambda-update-'));
 try {
  // Build and validate ALL target bundles before performing any AWS upload.
  const artifacts = buildAllTargets({ targets, workDir, buildBundle });

  const sdk = commands || (await import('@aws-sdk/client-lambda'));
  const client = lambdaClient || new sdk.LambdaClient({ region });

  const results = [];
  for (let i = 0; i < artifacts.length; i += 1) {
   const artifact = artifacts[i];
   try {
    results.push(await updateLambdaCodeSafe({
     name: artifact.name,
     zipBuffer: artifact.zipBuffer,
     lambdaClient: client,
     commands: sdk,
     waitActive,
     waitUpdated,
     maxAttempts,
     logger
    }));
   } catch (err) {
    if (isPaired && results.length > 0) {
     const succeededSummary = results
      .map(r => `${r.name} (version: ${r.version}, revision: ${r.revisionId || 'unknown'})`)
      .join(', ');
     const remainingNames = artifacts.slice(i + 1).map(a => a.name);
     const remainingLine = remainingNames.length > 0
      ? `\nNot attempted: ${remainingNames.join(', ')}.`
      : '';
     const errLabel = `${err?.name || 'Error'}: ${err?.message || String(err)}`;
     throw new Error(
      `Partial paired Lambda code update failure.\n` +
      `Succeeded: ${succeededSummary}.\n` +
      `Failed: ${artifact.name} (${errLabel}).` +
      remainingLine + `\n` +
      `Warning: API and Monitor may now be running different code versions until both are updated.\n` +
      `Safe rerun: rerun \`node aws/update-api.mjs\` (code-only and idempotent) to bring both Lambdas back in sync.`,
      { cause: err }
     );
    }
    throw err;
   }
  }
  return results;
 } finally {
  rmSync(workDir, { recursive: true, force: true });
 }
}

const isEntrypoint = (() => {
 try {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
 } catch {
  return false;
 }
})();

if (isEntrypoint) {
 await runPairedCodeUpdate({ argv: process.argv.slice(2) });
}
