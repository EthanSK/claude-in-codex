import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import { createBridge } from '../src/server.js';
import { DEFAULTS } from '../src/config.js';
import { State } from '../src/state.js';
import { CodexToolServer } from '../src/codexTools.js';

const localToken = 'test-only-'.repeat(5);
const login = 'Bearer synthetic-upstream-credential';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };

test('optional dedicated authentication protects HTTP and WebSocket without forwarding the local token', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-security-'));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, {'content-type':'application/json'});res.end('{}');
  });
  const wss = new WebSocketServer({ noServer:true });
  upstream.on('upgrade', (req, socket, head) => {
    seen.push(req.headers);
    wss.handleUpgrade(req,socket,head,client=>{client.on('error',()=>{});});
  });
  await listen(upstream);
  const { server } = createBridge({...DEFAULTS,localAuthToken:localToken,
    upstream:`http://127.0.0.1:${upstream.address().port}/backend-api/codex`,logLevel:'error'}, new State(path.join(dir,'state.json')));
  await listen(server);
  t.after(async()=>{for (const ws of wss.clients)ws.terminate();await close(server);await close(upstream);fs.rmSync(dir,{recursive:true,force:true});});
  const url=`http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(url+'/health')).status,403);
  assert.equal((await fetch(url+'/health',{headers:{'x-codex-bridge-token':'wrong'}})).status,403);
  const headers={'x-codex-bridge-token':localToken,authorization:login};
  assert.equal((await fetch(url+'/health',{headers})).status,200);
  assert.equal((await fetch(url+'/health',{headers:{...headers,origin:'https://example.invalid'}})).status,403);
  assert.equal((await fetch(url+'/backend-api/codex/example',{headers})).status,200);
  assert.equal(seen[0].authorization,login);
  assert.equal(seen[0]['x-codex-bridge-token'],undefined);
  const wsURL=url.replace('http:','ws:')+'/backend-api/codex/responses';
  await new Promise((resolve,reject)=>{
    const ws=new WebSocket(wsURL,{headers:{'x-codex-routing-hint':'model=gpt-6-sol'}});
    ws.on('error',()=>{});
    ws.once('unexpected-response',(_request,response)=>{assert.equal(response.statusCode,403);response.resume();resolve();});
    ws.once('open',()=>reject(new Error('unauthenticated WebSocket opened')));
  });
  await new Promise((resolve,reject)=>{
    const ws=new WebSocket(wsURL,{headers:{...headers,'x-codex-routing-hint':'model=gpt-6-sol'}});
    ws.once('open',()=>{ws.close();resolve();});ws.once('error',reject);
  });
  assert.equal(seen[1].authorization,login);
  assert.equal(seen[1]['x-codex-bridge-token'],undefined);
});
test('invalid explicitly configured local token fails closed', () => {
  assert.throws(()=>createBridge({...DEFAULTS,localAuthToken:''}), /at least 32/);
});
test('Codex-only mode disables native tools, settings and direct browser proxy even with full-access context', async t => {
  // This fake CLI only records invocation arguments; no MCP transport is exercised.
  t.mock.method(CodexToolServer.prototype,'listen',async()=>'/synthetic-codex-tool.sock');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ccb-codex-only-'));
  const record=path.join(dir,'argv.json');const fake=path.join(dir,'fake-cli');
  fs.writeFileSync(fake,`#!/usr/bin/env node
const fs=require('node:fs');const args=process.argv.slice(2);
if(args.includes('--help')){console.log('--permission-prompts --effort --include-partial-messages');process.exit(0);}
fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({args,cwd:process.cwd(),localTokenPresent:!!process.env.CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN}));
process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'system',subtype:'init',session_id:'synthetic',tools:[]}));console.log(JSON.stringify({type:'result',is_error:false,subtype:'success',session_id:'synthetic',result:'OK'}));});
`,{mode:0o700});
  const existing=process.env.CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN;
  process.env.CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN=localToken;
  const {server}=createBridge({...DEFAULTS,codexOnlyTools:true,localAuthToken:localToken,claudePath:fake,codexComputerUseMcpConfig:'/nonexistent/fake-browser-config',logLevel:'error'},new State(path.join(dir,'state.json')));
  await listen(server);
  t.after(async()=>{await close(server);if(existing==null)delete process.env.CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN;else process.env.CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN=existing;fs.rmSync(dir,{recursive:true,force:true});});
  const input=[{type:'message',role:'user',content:[{type:'input_text',text:`<environment_context><cwd>${dir}</cwd></environment_context>`}]},{type:'message',role:'developer',content:[{type:'input_text',text:'`sandbox_mode` is `danger-full-access`'}]},{type:'message',role:'user',content:[{type:'input_text',text:'Synthetic test'}]}];
  const resp=await fetch(`http://127.0.0.1:${server.address().port}/backend-api/codex/responses`,{method:'POST',headers:{'content-type':'application/json','thread-id':'fake-thread','x-codex-bridge-token':localToken},body:JSON.stringify({model:'claude-opus-5-6',input,tools:[{type:'function',name:'exec_command',description:'fake local tool'}]})});
  await resp.text();assert.equal(resp.status,200);
  const seen=JSON.parse(fs.readFileSync(record,'utf8'));const args=seen.args;
  assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk');
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--tools')+1],'');
  assert.equal(args[args.indexOf('--setting-sources')+1],'');
  assert.ok(args.includes('--strict-mcp-config'));assert.ok(args.includes('--disable-slash-commands'));
  const mcp=JSON.parse(args[args.indexOf('--mcp-config')+1]);
  assert.deepEqual(Object.keys(mcp.mcpServers),['codex']);
  assert.notEqual(seen.cwd,fs.realpathSync(dir));
  assert.equal(seen.localTokenPresent,false);
  const plan = {type:'message',role:'developer',content:[{type:'input_text',text:'<collaboration_mode># Plan Mode</collaboration_mode>'}]};
  const planResponse=await fetch(`http://127.0.0.1:${server.address().port}/backend-api/codex/responses`,{method:'POST',headers:{'content-type':'application/json','thread-id':'fake-plan-thread','x-codex-bridge-token':localToken},body:JSON.stringify({model:'claude-opus-5-6',input:[...input.slice(0,2),plan,input[2]],tools:[{type:'function',name:'exec_command',description:'fake local tool'}]})});
  await planResponse.text();assert.equal(planResponse.status,200);
  const planArgs=JSON.parse(fs.readFileSync(record,'utf8')).args;
  assert.equal(planArgs[planArgs.indexOf('--permission-mode')+1],'plan');
  assert.ok(!planArgs.includes('--allowedTools'),'relayed tools must not be preapproved in Plan Mode');
  assert.match(planArgs[planArgs.indexOf('--append-system-prompt')+1],/Plan mode.*Do not perform writes or other mutations/i);
});

test('startup fails closed for unreadable, malformed or non-object configuration', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ccb-config-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'config.json');
  const run=()=>spawnSync(process.execPath,['--input-type=module','-e',
    'const {loadConfig}=await import('+JSON.stringify(new URL('../src/config.js',import.meta.url).href)+');const c=loadConfig();console.log(JSON.stringify({codexOnlyTools:c.codexOnlyTools,hasToken:!!c.localAuthToken}));'],
    {encoding:'utf8',env:{...process.env,CODEX_CLAUDE_BRIDGE_HOME:dir}});
  assert.equal(run().status,0,'missing configuration remains supported');
  fs.writeFileSync(file,JSON.stringify({codexOnlyTools:true,localAuthToken:localToken}));
  const valid=run();assert.equal(valid.status,0);assert.deepEqual(JSON.parse(valid.stdout),{codexOnlyTools:true,hasToken:true});
  for(const bad of ['{"localAuthToken":','null','[]']){
    fs.writeFileSync(file,bad);
    assert.notEqual(run().status,0,'invalid configuration must not silently restart');
  }
  fs.rmSync(file);fs.mkdirSync(file);
  assert.notEqual(run().status,0,'non-ENOENT read error must prevent startup');
});
