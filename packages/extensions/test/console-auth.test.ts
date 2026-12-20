import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { clearConsoleJwksCache, extractBearerToken, FLOWS_CONSOLE_APP_MANIFEST, verifyConsoleToken, type ConsoleAuthConfig } from '../dist/index.js';

const now = 1_800_000_000;
const issuer='https://console.archwayai.com';
const audience='https://api.flows.archwayai.com/v1';
const rsa=generateKeyPairSync('rsa',{modulusLength:2048});
const ec=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const weak=generateKeyPairSync('rsa',{modulusLength:1024});
const jwk=(key:KeyObject,kid='key',alg='RS256'):JsonWebKey=>({...key.export({format:'jwk'}),kid,alg,use:'sig'});
const publicRsa=jwk(rsa.publicKey), publicEc=jwk(ec.publicKey,'ec','ES256');
const config:ConsoleAuthConfig={issuerUrl:issuer,resourceUri:audience,jwks:{keys:[publicRsa,publicEc]}};
const payload:Record<string,unknown>={iss:issuer,aud:audience,sub:'user_1',org_id:'org_1',org_role:'owner',actor_kind:'person',iat:now-60,exp:now+300,scope:'flows:read flows:write'};
function token(claims:Record<string,unknown>=payload,header:Record<string,unknown>={alg:'RS256',kid:'key',typ:'JWT'},key:KeyObject=rsa.privateKey):string {
  const encoded=[header,claims].map(x=>Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
  const signature=sign('sha256',Buffer.from(encoded),header.alg==='ES256'?{key,dsaEncoding:'ieee-p1363'}:key).toString('base64url');
  return `${encoded}.${signature}`;
}
const verify=(t:string,c:ConsoleAuthConfig=config)=>verifyConsoleToken(t,c,{now:()=>now*1000});
test('verifies real RSA and EC tokens and the supported claims',async()=>{
  for (const [role,store] of [['owner',false],['admin',false],['owner',true],['admin',true],['member',false],['viewer',false]] as const) {
    const claims={...payload,org_role:role,...(store?{store_id:'store_1',store_role:role}:{})};
    const result=await verify(token(claims)); assert.equal(result.ok,true,JSON.stringify(result));
    if(result.ok){assert.equal(result.actorKind,'person');assert.equal(result.expiresAtMs,(now+300)*1000);}
  }
  assert.equal((await verify(token(payload,{alg:'ES256',kid:'ec',typ:'application/at+jwt'},ec.privateKey))).ok,true);
  assert.equal((await verify(token({...payload,exp:now-20}))).ok,true);
  assert.equal((await verify(token(payload,{alg:'RS256',kid:'key',typ:'APPLICATION/AT+JWT'}))).ok,true);
});
test('rejects invalid tokens, keys, claims and configuration',async()=>{
  const unauthorized: Array<[string,ConsoleAuthConfig?]>=[
    [token({...payload,exp:now-31,iat:now-100})], [token({...payload,nbf:now+31})], [token({...payload,iat:now+31})],
    [token({...payload,aud:'https://wrong.example'})], [token({...payload,iss:'https://wrong.example'})],
    [token(payload,{alg:'none',kid:'key'})],[token(payload,{alg:'HS256',kid:'key'})],[token(payload,{alg:'RS256',kid:'key',crit:['x']})],
    [token(payload,{alg:'RS256',kid:'missing'})], [token(payload,{alg:'RS256',kid:'weak'},weak.privateKey),{...config,jwks:{keys:[jwk(weak.publicKey,'weak')]}}],
    [token(),{...config,jwks:{keys:[{...publicRsa,d:'private'}]}}],
    [token(),{...config,clockSkewSeconds:31}], [token(),{...config,resourceUri:'http://example.com'}], [token(),{...config,issuerUrl:issuer+'?x=1'}], [token(),{...config,issuerUrl:issuer+'?'}], [token(),{...config,issuerUrl:issuer+'#'}], [token(),{...config,resourceUri:audience+'#x'}],
    [token(),{...config,issuerUrl:'https://CONSOLE.archwayai.com'}], [token(),{...config,issuerUrl:issuer+'/a/../'}],
  ];
  const valid=token();const parts=valid.split('.');
  unauthorized.push([`${parts[0]}.${Buffer.from(JSON.stringify({...payload,org_id:'changed'})).toString('base64url')}.${parts[2]}`]);
  const signature=Buffer.from(parts[2]!,'base64url');signature[0]=signature[0]!^1;unauthorized.push([`${parts[0]}.${parts[1]}.${signature.toString('base64url')}`]);
  for(const [t,c] of unauthorized){const result=await verify(t,c);assert.equal(result.ok,false);if(!result.ok)assert.equal(result.status,401);}
  for(const [claims,reason] of [[{...payload,actor_kind:undefined},'invalid_actor_kind'],[{...payload,actor_kind:'agent'},'invalid_actor_kind'],[{...payload,org_role:'member',store_id:'s',store_role:'member'},'non_admin_store_claim'],[{...payload,org_role:'viewer',store_id:'s',store_role:'viewer'},'non_admin_store_claim'],[{...payload,store_id:'s'},'incomplete_store_claim'],[{...payload,store_id:'s',store_role:'admin'},'invalid_store_claim']] as const) {const result=await verify(token(claims));assert.equal(result.ok,false);if(!result.ok){assert.equal(result.status,403);assert.equal(result.reason,reason);}}
  const missing=await verify(token(),{...config,requiredScopes:['flows:admin']});assert.equal(missing.ok,false);if(!missing.ok){assert.equal(missing.status,403);assert.equal(missing.reason,'insufficient_scope');}
});
test('JWKS cache enforces TTL, rotation, cooldown and failed fetch retention',async()=>{
  clearConsoleJwksCache(); let clock=now*1000;let calls=0;let keys:JsonWebKey[]=[publicRsa];let fail=false;
  const fetcher:typeof fetch=async()=>{calls++;if(fail)throw new Error('offline');return new Response(JSON.stringify({keys}),{status:200,headers:{'content-type':'application/json'}});};
  const remote:ConsoleAuthConfig={issuerUrl:issuer,resourceUri:audience,jwksUri:'https://console.archwayai.com/jwks',jwksCacheTtlSeconds:60,jwksCooldownSeconds:10};
  const check=(t:string)=>verifyConsoleToken(t,remote,{now:()=>clock,fetch:fetcher,timeoutMs:1000});
  assert.equal((await check(token({...payload,iss:'https://other.example'}))).ok,false);assert.equal(calls,0);
  assert.equal((await check(token({...payload,aud:'https://other.example'}))).ok,false);assert.equal(calls,0);
  assert.equal((await check(token({...payload,exp:now-31,iat:now-100}))).ok,false);assert.equal(calls,0);
  assert.equal((await check(token())).ok,true);assert.equal(calls,1);assert.equal((await check(token())).ok,true);assert.equal(calls,1);
  const rotated=token(payload,{alg:'ES256',kid:'ec'},ec.privateKey); keys=[publicRsa,publicEc];
  assert.equal((await check(rotated)).ok,false);assert.equal(calls,1);clock+=11000;assert.equal((await check(rotated)).ok,true);assert.equal(calls,2);
  clock+=11000;fail=true;const unknown=token(payload,{alg:'RS256',kid:'unknown'});assert.equal((await check(unknown)).ok,false);assert.equal(calls,3);assert.equal((await check(unknown)).ok,false);assert.equal(calls,3);assert.equal((await check(token())).ok,true);
  clock+=61000;assert.equal((await check(token())).ok,false);assert.equal(calls,4);assert.equal((await check(token())).ok,false);assert.equal(calls,4);
  clock+=11000;fail=false;assert.equal((await check(token())).ok,true);assert.equal(calls,5);
  clearConsoleJwksCache(); fail=true; const before=calls; await Promise.all([check(token()),check(token()),check(token())]); assert.equal(calls,before+1); assert.equal((await check(token())).ok,false); assert.equal(calls,before+1);
});
test('bearer extraction and estate console manifest',()=>{
  assert.equal(extractBearerToken('Bearer abc.def'), 'abc.def');assert.equal(extractBearerToken('bearer abc'), 'abc');
  for(const bad of [null,'Basic abc','Bearer ','Bearer a b'])assert.equal(extractBearerToken(bad),null);
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.schema,'archway.console-app.v1');assert.equal(FLOWS_CONSOLE_APP_MANIFEST.tier,1);assert.equal(FLOWS_CONSOLE_APP_MANIFEST.surfaces.mcpPath,'/mcp');assert.equal(FLOWS_CONSOLE_APP_MANIFEST.auth.roleMap.member,'read_only');assert.deepEqual(FLOWS_CONSOLE_APP_MANIFEST.deepLinks,{flows:'/flows',runs:'/runs'});
});
