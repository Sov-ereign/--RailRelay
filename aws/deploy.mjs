import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
 ApiGatewayV2Client,
 CreateApiCommand,
 CreateIntegrationCommand,
 CreateRouteCommand,
 CreateStageCommand,
 GetApisCommand,
 GetIntegrationsCommand,
 GetRoutesCommand,
 GetStagesCommand,
 UpdateIntegrationCommand
} from '@aws-sdk/client-apigatewayv2';
import { EventBridgeClient, PutRuleCommand, PutTargetsCommand } from '@aws-sdk/client-eventbridge';
import {
 AttachRolePolicyCommand,
 CreateRoleCommand,
 GetRoleCommand,
 GetUserCommand,
 IAMClient,
 PutRolePolicyCommand
} from '@aws-sdk/client-iam';
import {
 AddPermissionCommand,
 CreateFunctionCommand,
 GetFunctionCommand,
 InvokeCommand,
 LambdaClient,
 UpdateFunctionCodeCommand,
 UpdateFunctionConfigurationCommand,
 waitUntilFunctionActiveV2,
 waitUntilFunctionUpdatedV2
} from '@aws-sdk/client-lambda';

const region = process.env.AWS_REGION || 'ap-south-1';
const tableName = process.env.DYNAMODB_TABLE || 'RailRelayTable';
const topicArn = process.env.SNS_TOPIC_ARN || '';
const scheduleExpression = process.env.MONITOR_SCHEDULE || 'rate(15 minutes)';

if (!process.env.RAILRADAR_API_KEY && !process.env.RAILRADAR_FALLBACK_API_KEY && !process.env.RAILRADAR_FALLBACK_API_KEYS) {
 throw new Error('RAILRADAR_API_KEY or a fallback RailRadar key must be set in .env before deploying.');
}
if (!topicArn) {
 throw new Error('SNS_TOPIC_ARN must be set in .env before deploying.');
}

const iam = new IAMClient({ region });
const lambda = new LambdaClient({ region });
const events = new EventBridgeClient({ region });
const apigw = new ApiGatewayV2Client({ region });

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
 const user = await iam.send(new GetUserCommand({}));
 return user.User.Arn.split(':')[4];
}

async function ensureLambdaRole(accountId) {
 const roleName = 'RailRelayLambdaRole';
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
   Description: 'Execution role for RailRelay API and EventBridge Monitor Lambdas'
  }));
  roleArn = res.Role.Arn;
  created = true;
 }

 await iam.send(new AttachRolePolicyCommand({
  RoleName: roleName,
  PolicyArn: 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'
 }));

 const tableArn = `arn:aws:dynamodb:${region}:${accountId}:table/${tableName}`;
 const inlinePolicy = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
   {
    Effect: 'Allow',
    Action: [
     'dynamodb:GetItem',
     'dynamodb:PutItem',
     'dynamodb:UpdateItem',
     'dynamodb:DeleteItem',
     'dynamodb:Query',
     'dynamodb:Scan'
    ],
    Resource: [tableArn, `${tableArn}/index/*`]
   },
   {
    Effect: 'Allow',
    Action: ['sns:Publish'],
    Resource: [topicArn]
   },
   {
    Effect: 'Allow',
    Action: ['sns:Publish'],
    Resource: '*',
    Condition: { StringEquals: { 'sns:Protocol': 'sms' } }
   }
  ]
 });

 await iam.send(new PutRolePolicyCommand({
  RoleName: roleName,
  PolicyName: 'RailRelayDynamoAndSnsAccess',
  PolicyDocument: inlinePolicy
 }));

 if (created) {
  console.log('Waiting 12s for IAM role propagation...');
  await new Promise(r => setTimeout(r, 12000));
 }
 return roleArn;
}

async function upsertLambda({ name, description, zipBuffer, roleArn, envVars }) {
 const cleanEnv = {};
 for (const [k, v] of Object.entries(envVars)) {
  if (v !== undefined && v !== null && v !== '') cleanEnv[k] = String(v);
 }

 let fnArn;
 try {
  const existing = await lambda.send(new GetFunctionCommand({ FunctionName: name }));
  fnArn = existing.Configuration.FunctionArn;
  await lambda.send(new UpdateFunctionCodeCommand({ FunctionName: name, ZipFile: zipBuffer }));
  await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: name });
  await lambda.send(new UpdateFunctionConfigurationCommand({
   FunctionName: name,
   Description: description,
   Role: roleArn,
   Handler: 'index.handler',
   Runtime: 'nodejs22.x',
   Timeout: 20,
   MemorySize: 256,
   Environment: { Variables: cleanEnv }
  }));
  await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: name });
 } catch (e) {
  if (e.name !== 'ResourceNotFoundException') throw e;
  const created = await lambda.send(new CreateFunctionCommand({
   FunctionName: name,
   Description: description,
   Runtime: 'nodejs22.x',
   Role: roleArn,
   Handler: 'index.handler',
   Code: { ZipFile: zipBuffer },
   Timeout: 20,
   MemorySize: 256,
   Environment: { Variables: cleanEnv }
  }));
  fnArn = created.FunctionArn;
  await waitUntilFunctionActiveV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: name });
 }
 return fnArn;
}

async function ensurePermission(params) {
 try {
  await lambda.send(new AddPermissionCommand(params));
 } catch (e) {
  if (e.name !== 'ResourceConflictException') throw e;
 }
}

async function ensureEventBridgeRule(monitorArn) {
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

async function ensureHttpApi(apiLambdaArn, accountId) {
 const apiName = 'RailRelayHttpApi';
 const list = await apigw.send(new GetApisCommand({}));
 let api = (list.Items || []).find(a => a.Name === apiName);
 if (!api) {
  api = await apigw.send(new CreateApiCommand({
   Name: apiName,
   ProtocolType: 'HTTP',
   Description: 'RailRelay serverless HTTP API'
  }));
 }
 const apiId = api.ApiId;

 const integrations = await apigw.send(new GetIntegrationsCommand({ ApiId: apiId }));
 let integration = (integrations.Items || [])[0];
 if (!integration) {
  integration = await apigw.send(new CreateIntegrationCommand({
   ApiId: apiId,
   IntegrationType: 'AWS_PROXY',
   IntegrationUri: apiLambdaArn,
   PayloadFormatVersion: '2.0'
  }));
 } else {
  await apigw.send(new UpdateIntegrationCommand({
   ApiId: apiId,
   IntegrationId: integration.IntegrationId,
   IntegrationType: 'AWS_PROXY',
   IntegrationUri: apiLambdaArn,
   PayloadFormatVersion: '2.0'
  }));
 }

 const routes = await apigw.send(new GetRoutesCommand({ ApiId: apiId }));
 if (!(routes.Items || []).some(r => r.RouteKey === '$default')) {
  await apigw.send(new CreateRouteCommand({
   ApiId: apiId,
   RouteKey: '$default',
   Target: `integrations/${integration.IntegrationId}`
  }));
 }

 const stages = await apigw.send(new GetStagesCommand({ ApiId: apiId }));
 if (!(stages.Items || []).some(s => s.StageName === '$default')) {
  await apigw.send(new CreateStageCommand({
   ApiId: apiId,
   StageName: '$default',
   AutoDeploy: true
  }));
 }

 await ensurePermission({
  FunctionName: 'RailRelayApi',
  StatementId: 'AllowApiGatewayInvoke',
  Action: 'lambda:InvokeFunction',
  Principal: 'apigateway.amazonaws.com',
  SourceArn: `arn:aws:execute-api:${region}:${accountId}:${apiId}/*/*`
 });

 return api.ApiEndpoint || `https://${apiId}.execute-api.${region}.amazonaws.com`;
}

const workDir = mkdtempSync(path.join(tmpdir(), 'railrelay-aws-'));
try {
 console.log('Bundling Lambda artifacts...');
 const monitorZip = buildLambdaZip('aws/monitor.mjs', workDir, 'monitor');
 const apiZip = buildLambdaZip('aws/api.mjs', workDir, 'api');

 const accountId = await resolveAccountId();
 console.log(`Deploying to AWS account ${accountId} (${region})...`);

 const roleArn = await ensureLambdaRole(accountId);
 console.log('IAM Role ready:', roleArn);

 const commonEnv = {
  DYNAMODB_TABLE: tableName,
  SNS_TOPIC_ARN: topicArn,
  SNS_SMS_ENABLED: 'true',
  RAILRADAR_API_KEY: process.env.RAILRADAR_API_KEY,
  RAILRADAR_FALLBACK_API_KEY: process.env.RAILRADAR_FALLBACK_API_KEY,
  RAILRADAR_FALLBACK_API_KEYS: process.env.RAILRADAR_FALLBACK_API_KEYS,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
  FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
  FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY,
  DEVICE_SECRET_PEPPER: process.env.DEVICE_SECRET_PEPPER,
  MONITOR_TRIGGER_SECRET: process.env.MONITOR_TRIGGER_SECRET
 };

 if (!commonEnv.DEVICE_SECRET_PEPPER) {
  console.warn('Warning: DEVICE_SECRET_PEPPER is not set; device secret hashing will lack a server pepper.');
 }
 if (!commonEnv.MONITOR_TRIGGER_SECRET) {
  console.warn('Warning: MONITOR_TRIGGER_SECRET is not set; POST /api/monitor/run will reject requests.');
 }

 const monitorArn = await upsertLambda({
  name: 'RailRelayMonitor',
  description: 'EventBridge-triggered Lambda calculating train delays and connection risk',
  zipBuffer: monitorZip,
  roleArn,
  envVars: commonEnv
 });
 console.log('Monitor Lambda ready:', monitorArn);

 const ruleArn = await ensureEventBridgeRule(monitorArn);
 console.log('EventBridge Schedule ready:', ruleArn);

 const apiArn = await upsertLambda({
  name: 'RailRelayApi',
  description: 'RailRelay HTTP API Lambda backed by DynamoDB and SNS',
  zipBuffer: apiZip,
  roleArn,
  envVars: {
   ...commonEnv,
   CORS_ORIGINS: process.env.CORS_ORIGINS || 'https://rail-relay.vercel.app,http://localhost:5173,http://localhost:8100,capacitor://localhost,http://localhost,https://localhost'
  }
 });
 console.log('API Lambda ready:', apiArn);

 const apiUrl = await ensureHttpApi(apiArn, accountId);
 console.log('API Gateway URL:', apiUrl);

 const invokeRes = await lambda.send(new InvokeCommand({
  FunctionName: 'RailRelayMonitor',
  Payload: Buffer.from(JSON.stringify({}))
 }));
 const monitorOutput = JSON.parse(Buffer.from(invokeRes.Payload).toString('utf8'));
 console.log('Monitor Lambda test invoke:', JSON.stringify(monitorOutput));

 const healthRes = await fetch(`${apiUrl}/api/health`);
 const healthBody = await healthRes.json();
 console.log('Live API Gateway /api/health:', JSON.stringify(healthBody));
} finally {
 rmSync(workDir, { recursive: true, force: true });
}
