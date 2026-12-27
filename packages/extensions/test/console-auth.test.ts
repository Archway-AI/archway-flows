import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
function token(claims:Record<string,unknown>=payload,header:Record<string,unknown>={alg:'RS256',kid:'key',typ:'at+jwt'},key:KeyObject=rsa.privateKey):string {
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
test('gives the name of the person only for the profile scope, and only a readable one',async()=>{
  const nameOf=async(claims:Record<string,unknown>)=>{const result=await verify(token({...payload,...claims}));assert.equal(result.ok,true);return result.ok?result.name:undefined;};
  assert.equal(await nameOf({scope:'flows:read profile',name:' Ada\u202e Example '}),'Ada Example');
  for(const claims of [{name:'Ada Example'},{scope:'flows:read profile'},{scope:'flows:read profile',name:7},{scope:'flows:read profile',name:'\n'},{scope:'flows:read profile',name:'a'.repeat(201)}]) assert.equal(await nameOf(claims),undefined);
});
test('rejects invalid tokens, keys, claims and configuration',async()=>{
  const unauthorized: Array<[string,string,ConsoleAuthConfig?]>=[
    [token({...payload,exp:now-31,iat:now-100}),'invalid_claims'], [token({...payload,nbf:now+31}),'invalid_claims'], [token({...payload,iat:now+31}),'invalid_claims'],
    [token({...payload,aud:'https://wrong.example'}),'invalid_claims'], [token({...payload,iss:'https://wrong.example'}),'invalid_claims'],
    [token(payload,{alg:'none',kid:'key',typ:'at+jwt'}),'invalid_header'],[token(payload,{alg:'HS256',kid:'key',typ:'at+jwt'}),'invalid_header'],[token(payload,{alg:'RS256',kid:'key',typ:'at+jwt',crit:['x']}),'invalid_header'],
    [token(payload,{alg:'RS256',kid:'missing',typ:'at+jwt'}),'invalid_token'], [token(payload,{alg:'RS256',kid:'weak',typ:'at+jwt'},weak.privateKey),'invalid_token',{...config,jwks:{keys:[jwk(weak.publicKey,'weak')]}}],
    [token(),'invalid_token',{...config,jwks:{keys:[{...publicRsa,d:'private'}]}}],
    [token(),'invalid_config',{...config,clockSkewSeconds:31}], [token(),'invalid_config',{...config,resourceUri:'http://example.com'}], [token(),'invalid_config',{...config,issuerUrl:issuer+'?x=1'}], [token(),'invalid_config',{...config,issuerUrl:issuer+'?'}], [token(),'invalid_config',{...config,issuerUrl:issuer+'#'}], [token(),'invalid_config',{...config,resourceUri:audience+'#x'}],
    [token(),'invalid_config',{...config,issuerUrl:'https://CONSOLE.archwayai.com'}], [token(),'invalid_config',{...config,issuerUrl:issuer+'/a/../'}],
  ];
  const valid=token();const parts=valid.split('.');
  unauthorized.push([`${parts[0]}.${Buffer.from(JSON.stringify({...payload,org_id:'changed'})).toString('base64url')}.${parts[2]}`,'invalid_signature']);
  const signature=Buffer.from(parts[2]!,'base64url');signature[0]=signature[0]!^1;unauthorized.push([`${parts[0]}.${parts[1]}.${signature.toString('base64url')}`,'invalid_signature']);
  for(const [t,expectedReason,c] of unauthorized){const result=await verify(t,c);assert.equal(result.ok,false);if(!result.ok){assert.equal(result.status,401);assert.equal(result.reason,expectedReason);}}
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
  const rotated=token(payload,{alg:'ES256',kid:'ec',typ:'at+jwt'},ec.privateKey); keys=[publicRsa,publicEc];
  assert.equal((await check(rotated)).ok,false);assert.equal(calls,1);clock+=11000;assert.equal((await check(rotated)).ok,true);assert.equal(calls,2);
  clock+=11000;fail=true;const unknown=token(payload,{alg:'RS256',kid:'unknown',typ:'at+jwt'});assert.equal((await check(unknown)).ok,false);assert.equal(calls,3);assert.equal((await check(unknown)).ok,false);assert.equal(calls,3);assert.equal((await check(token())).ok,true);
  clock+=61000;assert.equal((await check(token())).ok,false);assert.equal(calls,4);assert.equal((await check(token())).ok,false);assert.equal(calls,4);
  clock+=11000;fail=false;assert.equal((await check(token())).ok,true);assert.equal(calls,5);
  clearConsoleJwksCache(); fail=true; const before=calls; await Promise.all([check(token()),check(token()),check(token())]); assert.equal(calls,before+1); assert.equal((await check(token())).ok,false); assert.equal(calls,before+1);
});
test('bearer extraction and estate console manifest',()=>{
  assert.equal(extractBearerToken('Bearer abc.def'), 'abc.def');assert.equal(extractBearerToken('bearer abc'), 'abc');
  for(const bad of [null,'Basic abc','Bearer ','Bearer a b'])assert.equal(extractBearerToken(bad),null);
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.schema,'archway.console-app.v1');
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.tier,1);
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.surfaces.mcpPath,'/v1/mcp');
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.surfaces.openapiPath,'/v1/openapi.json');
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.surfaces.agentCardPath,'/.well-known/agent-card.json');
  assert.equal(FLOWS_CONSOLE_APP_MANIFEST.surfaces.llmsTxtPath,'/llms.txt');
  assert.deepEqual(FLOWS_CONSOLE_APP_MANIFEST.auth.allowedRoles,['owner','admin','member','viewer']);
  assert.deepEqual(FLOWS_CONSOLE_APP_MANIFEST.auth.roleMap,{owner:'operator',admin:'operator',member:'read_only',viewer:'read_only'});
  assert.ok(FLOWS_CONSOLE_APP_MANIFEST.pairedApps.includes('crm'));
  assert.ok(FLOWS_CONSOLE_APP_MANIFEST.pairedApps.includes('action-ledger'));
  assert.deepEqual(FLOWS_CONSOLE_APP_MANIFEST.deepLinks,{flows:'/flows',runs:'/runs',extensions:'/extensions'});
  const rootManifest = JSON.parse(readFileSync(new URL('../../../console-app.manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(rootManifest, FLOWS_CONSOLE_APP_MANIFEST);
});

test('access tokens require access-token type, audience, scopes, client and bounded lifetime',async()=>{
  const good={alg:'RS256',kid:'key',typ:'at+jwt'};
  const check=async(t:string,reason:string,c:ConsoleAuthConfig=config)=>{const r=await verify(t,c);assert.equal(r.ok,false);if(!r.ok)assert.equal(r.reason,reason);};
  for(const header of [{alg:'RS256',kid:'key'}, {...good,typ:'JWT'}, {...good,typ:'id+jwt'}]) await check(token(payload,header),'invalid_header');
  await check(token({...payload,iat:now-90000,exp:now+300},good),'invalid_claims');
  await check(token({...payload,iat:now+300,exp:now+300},good),'invalid_claims');
  await check(token({...payload,aud:['https://wrong.example']},good),'invalid_claims');
  assert.equal((await verify(token({...payload,aud:['https://wrong.example',audience]},good))).ok,true);
  await check(token({...payload,scope:123},good),'invalid_scope');
  await check(token({...payload,scope:undefined},good),'insufficient_scope');
  await check(token(payload,good), 'invalid_claims', {...config,allowedClientIds:['trusted']});
  assert.equal((await verify(token({...payload,client_id:'trusted'},good),{...config,allowedClientIds:['trusted']})).ok,true);
  assert.equal((await verify(token({...payload,azp:'trusted'},good),{...config,allowedClientIds:['trusted']})).ok,true);
  const proto=JSON.parse(JSON.stringify(payload).replace(/}$/,',"__proto__":{"admin":true}}')); await check(token(proto,good),'invalid_token');
});

test('rejects malformed encodings, signatures and inappropriate JWKs with exact reasons',async()=>{
  const good={alg:'RS256',kid:'key',typ:'at+jwt'}; const t=token(payload,good); const [h,p,s]=t.split('.');
  for(const candidate of [`${h}=.${p}.${s}`,`${h}.${p}.${s}=`,`${h}.${p}.${s}+`,`${h}.${p}.${s}/`,`${h}.${p}.${s!.slice(0,-1)}B`]) {const r=await verify(candidate); assert.equal(r.ok,false);if(!r.ok)assert.equal(r.reason,'invalid_token');}
  const encoded=[{alg:'ES256',kid:'ec',typ:'at+jwt'},payload].map(x=>Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
  const der=sign('sha256',Buffer.from(encoded),ec.privateKey).toString('base64url');
  for(const sig of [der,Buffer.alloc(63).toString('base64url')]){const r=await verify(`${encoded}.${sig}`);assert.equal(r.ok,false);if(!r.ok)assert.equal(r.reason,'invalid_signature');}
  for(const keys of [[publicRsa,publicRsa],[{...publicRsa,use:'enc'}],[{...publicRsa,key_ops:['sign']}],[{...publicRsa,alg:'ES256'}],[{...publicRsa,e:'Aw'}]]) {const r=await verify(t,{...config,jwks:{keys}});assert.equal(r.ok,false);if(!r.ok)assert.equal(r.reason,'invalid_token');}
});

test('JWKS origin, content type, limits and outages fail closed',async()=>{
  const t=token(payload,{alg:'RS256',kid:'key',typ:'at+jwt'}); const remote:ConsoleAuthConfig={issuerUrl:issuer,resourceUri:audience,jwksUri:issuer+'/jwks'};
  const run=async(c:ConsoleAuthConfig,fetcher:typeof fetch)=>{clearConsoleJwksCache();return verifyConsoleToken(t,c,{now:()=>now*1000,fetch:fetcher,timeoutMs:10});};
  const cross=await run({...remote,jwksUri:'https://other.example/jwks'},async()=>new Response());assert.equal(cross.ok,false);if(!cross.ok)assert.equal(cross.reason,'invalid_config');
  const cases:[typeof fetch,number,string][]=[
    [async()=>new Response('outage',{status:503}),503,'jwks_unavailable'],
    [async()=>new Response('rate limited',{status:429}),503,'jwks_unavailable'],
    [async()=>{throw new Error('offline');},503,'jwks_unavailable'],
    [async()=>new Response(JSON.stringify({keys:[publicRsa]}),{headers:{'content-type':'text/html'}}),401,'invalid_token'],
    [async()=>new Response('x'.repeat(262145),{headers:{'content-type':'application/json'}}),401,'invalid_token'],
    [async()=>new Response(JSON.stringify({keys:Array(101).fill(publicRsa)}),{headers:{'content-type':'application/json'}}),401,'invalid_token'],
    [async()=>Response.redirect(issuer+'/other'),401,'invalid_token'],
    [async(_input,init)=>new Promise((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>reject(new Error('timeout')))),503,'jwks_unavailable'],
  ];
  for(const [fetcher,status,reason] of cases){const r=await run(remote,fetcher);assert.equal(r.ok,false);if(!r.ok){assert.equal(r.status,status);assert.equal(r.reason,reason);}}
  const allowed=await run({...remote,jwksUri:'https://other.example/jwks',allowedJwksOrigins:['https://other.example']},async()=>new Response(JSON.stringify({keys:[publicRsa]}),{headers:{'content-type':'application/jwk-set+json'}})); assert.equal(allowed.ok,true);
  const badCooldown=await run({...remote,jwksRefreshCooldownMs:4999},async()=>new Response()); assert.equal(badCooldown.ok,false);if(!badCooldown.ok)assert.equal(badCooldown.reason,'invalid_config');
});

test('first-party Console profile scope requires firstPartyClientIds and respects explicit requiredScopes', async () => {
  const profileToken = token({ ...payload, org_role: 'member', client_id: 'flows-first-party', scope: 'profile' });
  const deniedDefault = await verify(profileToken);
  assert.equal(deniedDefault.ok, false);
  if (!deniedDefault.ok) assert.equal(deniedDefault.reason, 'insufficient_scope');

  const misconfiguredNoFirstParty = await verify(profileToken, {
    ...config,
    acceptProfileScope: true,
    allowedClientIds: ['flows-first-party'],
  });
  assert.equal(misconfiguredNoFirstParty.ok, false);
  if (!misconfiguredNoFirstParty.ok) assert.equal(misconfiguredNoFirstParty.reason, 'invalid_config');

  // An allowlisted non-first-party client (e.g. CLI or third-party app) does NOT get implicit profile scope
  const allowlistedNonFirstParty = await verify(
    token({ ...payload, org_role: 'admin', client_id: 'partner-cli', scope: 'profile' }),
    {
      ...config,
      acceptProfileScope: true,
      allowedClientIds: ['flows-first-party', 'partner-cli'],
      firstPartyClientIds: ['flows-first-party'],
    },
  );
  assert.equal(allowlistedNonFirstParty.ok, false);
  if (!allowlistedNonFirstParty.ok) assert.equal(allowlistedNonFirstParty.reason, 'insufficient_scope');

  const allowedProfile = await verify(profileToken, {
    ...config,
    acceptProfileScope: true,
    allowedClientIds: ['flows-first-party', 'partner-cli'],
    firstPartyClientIds: ['flows-first-party'],
  });
  assert.equal(allowedProfile.ok, true);
  if (allowedProfile.ok) {
    assert.equal(allowedProfile.orgRole, 'member');
    assert.equal(allowedProfile.clientId, 'flows-first-party');
    assert.equal(allowedProfile.firstPartyProfileSession, true);
    assert.deepEqual(allowedProfile.scopes, ['profile']);
  }

  const explicitScopeEnforced = await verify(profileToken, {
    ...config,
    acceptProfileScope: true,
    firstPartyClientIds: ['flows-first-party'],
    requiredScopes: ['flows:write'],
  });
  assert.equal(explicitScopeEnforced.ok, false);
  if (!explicitScopeEnforced.ok) assert.equal(explicitScopeEnforced.reason, 'insufficient_scope');

  const restrictedWithExplicitScope = await verify(
    token({ ...payload, org_role: 'member', client_id: 'flows-first-party', scope: 'profile flows:read' }),
    { ...config, acceptProfileScope: true, firstPartyClientIds: ['flows-first-party'], requiredScopes: ['flows:write'] },
  );
  assert.equal(restrictedWithExplicitScope.ok, false);
  if (!restrictedWithExplicitScope.ok) assert.equal(restrictedWithExplicitScope.reason, 'insufficient_scope');

  const loopbackConfig: ConsoleAuthConfig = {
    issuerUrl: 'http://127.0.0.1:4100',
    resourceUri: 'http://127.0.0.1:4101/v1',
    jwks: { keys: [publicRsa] },
    allowLoopbackHttp: true,
    acceptProfileScope: true,
    firstPartyClientIds: ['flows-first-party'],
  };
  const loopbackToken = token({
    ...payload,
    iss: loopbackConfig.issuerUrl,
    aud: loopbackConfig.resourceUri,
    client_id: 'flows-first-party',
    scope: 'profile',
  });
  assert.equal((await verify(loopbackToken, loopbackConfig)).ok, true);
  assert.equal(
    (await verify(loopbackToken, { ...loopbackConfig, issuerUrl: 'http://example.com' })).ok,
    false,
  );
});

test('only returns a readable account email with email scope', async () => {
  for (const [scope, email, expected] of [
    ['flows:read email', 'maya@example.test', 'maya@example.test'],
    ['flows:read', 'maya@example.test', undefined],
    ['flows:read email', 'not an email', undefined],
  ]) {
    const result = await verify(token({ ...payload, scope, email }));
    assert.equal(result.ok && result.email, expected);
  }
});
