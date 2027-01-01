import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalizeConnectJson, computeToolDigest, computeConnectorDigest, deriveFlowToolAnnotations, handleFlowMcpJsonRpc } from '../dist/index.js';

test('Connect digests use UTF-16 ordering and strict integer JSON', () => {
  assert.equal(canonicalizeConnectJson({'\ue000':1,'😀':2}),'{"😀":2,"":1}');
  for (const value of [1.5, -0, Number.MAX_SAFE_INTEGER+1, '\ud800']) assert.throws(()=>canonicalizeConnectJson({value}));
  const expected='sha256:'+createHash('sha256').update('{"annotations":null,"inputSchema":{"😀":9007199254740991,"":-9007199254740991},"name":"😀"}').digest('hex');
  assert.equal(computeToolDigest({name:'😀',inputSchema:{'':-Number.MAX_SAFE_INTEGER,'😀':Number.MAX_SAFE_INTEGER},annotations:null} as any),expected);
  assert.equal(computeToolDigest({name:'x',description:undefined}),computeToolDigest({name:'x'}));
  assert.equal(computeConnectorDigest([{name:'b'},{name:'a'}]),computeConnectorDigest([{name:'a'},{name:'b'}]));
  assert.throws(()=>computeConnectorDigest([{name:'a'},{name:'a'}]));
});

const annotate = (nodes: any[]) => deriveFlowToolAnnotations({nodes} as any);
test('flow annotations account for effects and nested loop bodies', () => {
  const pure={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
  assert.deepEqual(annotate([{type:'branch'}]),pure);
  for (const type of ['split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets']) assert.deepEqual(annotate([{type}]), pure);
  for (const type of ['query', 'refresh_entity', 'llm']) {
    assert.deepEqual(annotate([{type}]), {...pure, openWorldHint:true});
    assert.deepEqual(annotate([{type, sideEffects:'none'}]), {...pure, openWorldHint:true});
    assert.equal(annotate([{type, sideEffects:'non_idempotent'}]).readOnlyHint, false);
  }
  assert.deepEqual(annotate([{type:'connect_tool',sideEffects:'none'}]),{...pure,openWorldHint:true});
  assert.deepEqual(annotate([{type:'connect_tool',sideEffects:'idempotent'}]),{...pure,readOnlyHint:false,openWorldHint:true});
  const destructive={readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true};
  for (const n of [{type:'connect_tool',sideEffects:'non_idempotent'},{type:'cli'},{type:'agent'},{type:'subflow'},{type:'for_each',body:[{type:'connect_tool',sideEffects:'non_idempotent'}]},{type:'for_each',body:{nodes:[{type:'connect_tool',sideEffects:'non_idempotent'}]}}]) assert.deepEqual(annotate([n]),destructive);
  assert.deepEqual(annotate([{type:'approval'}]),{...pure,readOnlyHint:false,idempotentHint:false,openWorldHint:true});
  assert.deepEqual(annotate([{type:'code'}]),{...pure,readOnlyHint:false,idempotentHint:false});
});

const record = (name: string, overrides: any = {}): any => ({published:true,enabled:true,flow:{schema:'archway.flows.definition.v1',slug:name,title:name,tenant:{connectProfileSlug:'store'},trigger:{id:'start',type:'mcp_tool',toolName:name,inputSchema:{type:'object',properties:{count:{type:'integer',minimum:1}},additionalProperties:false}},nodes:[{id:'done',type:'noop'}],edges:[]},...overrides});
test('MCP lists available tools and validates calls', async () => {
  const records=[record('z'),record('a'),record('hidden',{enabled:false}),record('draft',{published:false}),record('event',{flow:{...record('event').flow,trigger:{id:'start',type:'manual'}}})];
  let received: unknown; let status='succeeded';
  const services={auth:{ok:true as const,actorKind:'person' as const,subject:'u',orgId:'org-a',orgRole:'admin',scopes:['flows:read','flows:write'],expiresAtMs:9999999999999},listFlows:()=>records,invokeFlow:(_org:string,_name:string,args:unknown)=>{received=args;return {workflowId:'w',runId:'r',status,output:{done:true}};}};
  const call=async (method:string,params?:unknown):Promise<any>=>handleFlowMcpJsonRpc({jsonrpc:'2.0',id:1,method,...(params===undefined?{}:{params})},services);
  assert.equal((await call('initialize')).result.serverInfo.name,'archway-flows');
  const listed=await call('tools/list'); assert.deepEqual(listed.result.tools.map((t:any)=>t.name),['a','z']); assert.match(listed.result._meta.connectorDigest,/^sha256:[a-f0-9]{64}$/);
  assert.equal((await call('tools/call',{name:'a',_meta:{trace:'ok'}})).result.isError,false);
  const result=await call('tools/call',{name:'a'}); assert.deepEqual(received,{}); assert.deepEqual(result.result.structuredContent,{workflowId:'w',runId:'r',status:'succeeded',output:{done:true}}); assert.deepEqual(JSON.parse(result.result.content[0].text),result.result.structuredContent);
  for (status of ['failed','timed_out','timeout','cancelled']) assert.equal((await call('tools/call',{name:'a',arguments:{count:1}})).result.isError,true);
  for (const params of [{name:'missing'},{name:'hidden'},{name:'a',arguments:null},{name:'a',arguments:[]},{name:'a',arguments:{count:0}},{name:'a',arguments:{token:'secret'}},{name:'a',arguments:JSON.parse('{"__proto__":{}}')},{name:'a',extra:true}]) assert.equal((await call('tools/call',params)).error.code,-32602,JSON.stringify(params));
  assert.equal((await call('unknown')).error.code,-32601);
  assert.equal(((await handleFlowMcpJsonRpc({jsonrpc:'1.0',id:1,method:'initialize'},services)) as any).error.code,-32600);
  assert.equal(((await handleFlowMcpJsonRpc({jsonrpc:'2.0',id:1,method:'tools/list'},{...services,listFlows:()=>[record('same'),record('same')]})) as any).error.code,-32603);
});

test('MCP enforces tenant identity, scope, roles and safe notification behavior', async () => {
  const auth:any={ok:true,actorKind:'person',subject:'u',orgId:'org-a',orgRole:'owner',scopes:['flows:read','flows:write'],expiresAtMs:9999999999999};
  const write=record('write'); write.flow.nodes=[{id:'post',type:'http_request',method:'POST',sideEffects:'none'}];
  const read=record('read'); let calls=0; const observed:unknown[]=[];
  const services:any={auth,listFlows:(org:string)=>{observed.push(org);return org==='org-a'?[read,write]:[];},invokeFlow:(org:string,name:string,args:unknown,identity:unknown)=>{calls++; observed.push([org,name,args,identity]); return {workflowId:'w',runId:'r',status:'succeeded',output:{done:true}};}};
  const request=(method:string,params?:unknown,id:unknown=1)=>({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})});
  const call=async (method:string,params?:unknown,context:any=services):Promise<any>=>handleFlowMcpJsonRpc(request(method,params),context);
  for (const role of ['member','viewer']) { const context={...services,auth:{...auth,orgRole:role}}; assert.equal((await call('tools/call',{name:'write'},context)).error.code,-32003); assert.equal((await call('tools/call',{name:'read'},context)).error.code,-32003); assert.equal((await call('tools/list',undefined,context)).result.tools.length,2); }
  { const editorContext={...services,auth:{...auth,orgRole:'editor'}}; assert.equal((await call('tools/call',{name:'write'},editorContext)).error.code,-32003); assert.equal((await call('tools/call',{name:'read'},editorContext)).result.isError,false); }
  assert.equal((await call('tools/call',{name:'write'},{...services,auth:{...auth,scopes:['flows:read']}})).error.code,-32003);
  assert.equal((await call('tools/list',undefined,{...services,auth:{...auth,scopes:['flows:write']}})).error.code,-32003);
  assert.equal((await call('tools/call',{name:'read'},{...services,auth:{...auth,scopes:['flows:write']}})).error.code,-32003);
  assert.equal((await call('tools/call',{name:'read'},{...services,auth:{...auth,orgId:'org-b'}})).error.code,-32602);
  assert.ok(observed.includes('org-b')); assert.ok(observed.some(x=>Array.isArray(x)&&x[0]==='org-a'&&x[1]==='read'&&x[3]===auth || Array.isArray(x)&&x[0]==='org-a'&&x[1]==='read'&&x[3]?.orgId==='org-a'));
  const before=calls; assert.equal(await handleFlowMcpJsonRpc({jsonrpc:'2.0',method:'notifications/initialized'},services),null); assert.equal(await handleFlowMcpJsonRpc({jsonrpc:'2.0',method:'tools/call',params:{name:'write'}},services),null); assert.equal(calls,before);
  assert.equal(await handleFlowMcpJsonRpc({jsonrpc:'2.0',method:'unknown'},services),null);
  assert.deepEqual((await call('ping')).result,{});
  assert.equal(((await handleFlowMcpJsonRpc(request('ping',undefined,1.5),services)) as any).error.code,-32600);
  assert.equal(((await handleFlowMcpJsonRpc([request('ping')],services)) as any).error.code,-32600);
  assert.equal(annotate([{type:'http_request',method:'POST',sideEffects:'none'}]).readOnlyHint,false);
  assert.equal(annotate([{type:'http_request',method:'POST',sideEffects:'none'}]).destructiveHint,true);
});

test('MCP skips malformed descriptors and blocks unsafe or invalid outputs',async()=>{
  const auth:any={ok:true,actorKind:'person',subject:'u',orgId:'org-a',orgRole:'admin',scopes:['flows:read','flows:write'],expiresAtMs:9999999999999};
  const good=record('good'); good.flow.trigger.outputSchema={type:'object',properties:{value:{type:'integer'}},required:['value'],additionalProperties:false};
  const bad=record('bad'); bad.flow.trigger.inputSchema={type:'object',properties:{x:{type:'string',pattern:'(a+)+'}}};
  let status='succeeded'; let output:any={value:1}; let skipped=0;
  const services:any={auth,listFlows:()=>[bad,good],onSkippedFlow:()=>{skipped++;},invokeFlow:()=>({workflowId:'w',runId:'r',status,output})};
  const call=async(method:string,params?:unknown):Promise<any>=>handleFlowMcpJsonRpc({jsonrpc:'2.0',id:1,method,...(params===undefined?{}:{params})},services);
  const listed=await call('tools/list'); assert.deepEqual(listed.result.tools.map((x:any)=>x.name),['good']); assert.equal(skipped,1);
  for(status of ['unknown','terminated','running','failed','timed_out']) assert.equal((await call('tools/call',{name:'good'})).result.isError,true,status);
  status='completed'; assert.equal((await call('tools/call',{name:'good'})).result.isError,false);
  output={value:'wrong'}; assert.equal((await call('tools/call',{name:'good'})).result.isError,true);
  output={access_token:'sk_live_12345678901234567890'}; const secret=await call('tools/call',{name:'good'}); assert.equal(secret.result.isError,true); assert.doesNotMatch(JSON.stringify(secret),/sk_live_|access_token/);
});
