import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LambdaClient, UpdateFunctionCodeCommand, waitUntilFunctionUpdatedV2 } from '@aws-sdk/client-lambda';

const region=process.env.AWS_REGION||'ap-south-1';
const functionName=process.env.API_LAMBDA_NAME||'RailRelayApi';
const workDir=mkdtempSync(path.join(tmpdir(),'railrelay-api-update-'));
const outputFile=path.join(workDir,'index.cjs');
const zipFile=path.join(workDir,'api.zip');
const esbuild=path.resolve('node_modules/.bin/esbuild');
const client=new LambdaClient({region});

try{
 execFileSync(esbuild,[path.resolve('aws/api.mjs'),'--bundle','--platform=node','--target=node22','--format=cjs',`--outfile=${outputFile}`],{stdio:'inherit'});
 execFileSync('node',['-e',`const m=require(${JSON.stringify(outputFile)});if(typeof m.handler!=='function')throw new Error('RailRelayApi handler export is missing')`],{
  stdio:'inherit',
  env:{...process.env,AWS_LAMBDA_FUNCTION_NAME:functionName}
 });
 execFileSync('python3',['-c','import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED); z.write(sys.argv[2],"index.cjs"); z.close()',zipFile,outputFile],{stdio:'inherit'});
 const result=await client.send(new UpdateFunctionCodeCommand({FunctionName:functionName,ZipFile:readFileSync(zipFile)}));
 await waitUntilFunctionUpdatedV2({client,maxWaitTime:120},{FunctionName:functionName});
 console.log(`Updated ${functionName} in ${region}: ${result.Version||'unpublished latest'}`);
}finally{
 rmSync(workDir,{recursive:true,force:true});
}
