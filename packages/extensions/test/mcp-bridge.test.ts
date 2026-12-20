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
  const services={listFlows:()=>records,invokeFlow:(_r:unknown,args:unknown)=>{received=args;return {workflowId:'w',runId:'r',status,output:{done:true}};}};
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
