import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PureTsFlowValidator, validateFlowDefinition } from '../dist/validator.js';

function makeFlow(nodeExtra) {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'http-pagination-test',
    title: 'HTTP Pagination Test',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/items',
        sideEffects: 'none',
        ...nodeExtra,
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
  };
}

test('http_request pagination validates link_header, json_cursor, offset, maxPages, and mutual exclusion', () => {
  for (const valid of [
    { paginate: true },
    { pagination: { mode: 'none' } },
    { pagination: { mode: 'link_header', maxPages: 10 } },
    { pagination: { mode: 'json_cursor', cursorPath: 'meta.next_cursor', queryParam: 'page[cursor]', maxPages: 5 } },
    { pagination: { mode: 'offset', offsetParam: 'page[offset]', limitParam: 'page[limit]', limit: 50, startOffset: 0, itemsPath: 'data', hasMorePath: 'has_more', maxPages: 10 } },
    { pagination: { mode: 'offset', offsetParam: 'skip', limit: 25, itemsPath: '$' } },
    { headers: { Authorization: { $secretRef: 'connect:primary/stripe.api_key', prefix: 'Bearer ' } } },
  ]) {
    const res = validateFlowDefinition(makeFlow(valid), { strict: true });
    assert.equal(res.ok, true, `expected valid for ${JSON.stringify(valid)}, got ${JSON.stringify(res.findings)}`);
  }

  for (const invalid of [
    { paginate: true, pagination: { mode: 'link_header' } },
    { paginate: 'yes' },
    { method: 'POST', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' }, paginate: true },
    { method: 'POST', sideEffects: 'idempotent', idempotencyKey: { $expr: 'trigger.id' }, pagination: { mode: 'offset', offsetParam: 'offset', limit: 10, itemsPath: 'items' } },
    { sideEffects: 'idempotent', pagination: { mode: 'link_header' } },
    { pagination: { mode: 'none', maxPages: 3 } },
    { pagination: { mode: 'link_header', maxPages: 0 } },
    { pagination: { mode: 'link_header', maxPages: 11 } },
    { pagination: { mode: 'unknown_mode' } },
    { pagination: { mode: 'json_cursor', cursorPath: '__proto__.next', queryParam: 'cursor' } },
    { pagination: { mode: 'json_cursor', cursorPath: 'next', queryParam: 'bad param' } },
    { pagination: { mode: 'offset', offsetParam: 'offset', limitParam: 'offset', limit: 10, itemsPath: 'items' } },
    { pagination: { mode: 'offset', offsetParam: 'offset', limit: 0, itemsPath: 'items' } },
    { pagination: { mode: 'offset', offsetParam: 'offset', limit: 10 } },
    { pagination: { mode: 'offset', offsetParam: 'offset', limit: 10, hasMorePath: 'has_more' } },
    { pagination: { mode: 'offset', offsetParam: 'offset', limit: 10, startOffset: -1, itemsPath: 'items' } },
    { pagination: { mode: 'link_header', extraKey: 1 } },
  ]) {
    const res = validateFlowDefinition(makeFlow(invalid), { strict: true });
    assert.equal(res.ok, false, `expected invalid for ${JSON.stringify(invalid)}`);
    assert.ok(res.findings.some(f => f.rule === 'INVALID_HTTP_PAGINATION'), `expected INVALID_HTTP_PAGINATION for ${JSON.stringify(invalid)}`);
  }

  const wrongProfile = validateFlowDefinition(
    makeFlow({
      headers: { Authorization: { $secretRef: 'connect:other/stripe.api_key', prefix: 'Bearer ' } },
    }),
    { strict: true },
  );
  assert.equal(wrongProfile.ok, false);
  assert.ok(wrongProfile.findings.some(f => f.rule === 'FORBIDDEN_SECRET_PROFILE'));

  for (const badKey of ['connect:primary/1key', 'connect:primary/key/', `connect:primary/${'a'.repeat(129)}`]) {
    const res = validateFlowDefinition(
      makeFlow({ headers: { Authorization: { $secretRef: badKey, prefix: 'Bearer ' } } }),
      { strict: true },
    );
    assert.equal(res.ok, false, `expected reject for ${badKey}`);
  }

  const postNoKey = validateFlowDefinition(makeFlow({ method: 'POST', sideEffects: 'none' }), { strict: true });
  assert.equal(postNoKey.ok, false);
  assert.ok(postNoKey.findings.some(f => f.rule === 'MISSING_IDEMPOTENCY_KEY'));

  const postLiteralKey = validateFlowDefinition(
    makeFlow({ method: 'POST', sideEffects: 'non_idempotent', idempotencyKey: 'static-key' }),
    { strict: true },
  );
  assert.equal(postLiteralKey.ok, false);
  assert.ok(postLiteralKey.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));

  const postDynamicKey = validateFlowDefinition(
    makeFlow({ method: 'POST', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' } }),
    { strict: true },
  );
  assert.equal(postDynamicKey.ok, true);

  // HEAD allows link_header but rejects body-dependent json_cursor and offset pagination
  assert.equal(
    validateFlowDefinition(makeFlow({ method: 'HEAD', pagination: { mode: 'link_header' } }), { strict: true }).ok,
    true,
  );
  for (const headBad of [
    { method: 'HEAD', pagination: { mode: 'json_cursor', cursorPath: 'next', queryParam: 'c' } },
    { method: 'HEAD', pagination: { mode: 'offset', offsetParam: 'o', limit: 10, itemsPath: 'items' } },
  ]) {
    const res = validateFlowDefinition(makeFlow(headBad), { strict: true });
    assert.equal(res.ok, false);
    assert.ok(res.findings.some(f => f.rule === 'INVALID_HTTP_PAGINATION'));
  }

  // Strict parity with Rust: GET with sideEffects: non_idempotent requires dynamic $expr key, and sideEffects: null is rejected
  const getNonIdempLiteral = validateFlowDefinition(
    makeFlow({ method: 'GET', sideEffects: 'non_idempotent', idempotencyKey: 'literal-key' }),
    { strict: true },
  );
  assert.equal(getNonIdempLiteral.ok, false);
  assert.ok(getNonIdempLiteral.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));

  const nullSideEffects = validateFlowDefinition(
    makeFlow({ method: 'GET', sideEffects: null }),
    { strict: true },
  );
  assert.equal(nullSideEffects.ok, false);
  assert.ok(nullSideEffects.findings.some(f => f.rule === 'INVALID_SIDE_EFFECTS'));

  // Connect secret ref length parity: 161-char combined path allowed across all schemes; 162-char rejected
  const maxProfile = 'a'.repeat(32);
  const maxKey = 'b'.repeat(128);
  const longConnectFlow = makeFlow({
    headers: { Authorization: { $secretRef: `connect:${maxProfile}/${maxKey}`, prefix: 'Bearer ' } },
  });
  longConnectFlow.tenant.connectProfileSlug = maxProfile;
  assert.equal(validateFlowDefinition(longConnectFlow, { strict: true }).ok, true);
  longConnectFlow.tenant.connectProfileSlug = 'a'.repeat(33);
  longConnectFlow.nodes[0].headers.Authorization.$secretRef = `connect:${'a'.repeat(33)}/${maxKey}`;
  assert.equal(validateFlowDefinition(longConnectFlow, { strict: true }).ok, false);

  // Embedded subflow profile mismatch rejected in strict mode
  const mismatchSubflow = {
    schema: 'archway.flows.definition.v1',
    slug: 'parent-flow',
    title: 'Parent',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{
      id: 'sub',
      type: 'subflow',
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: 'child-flow',
        title: 'Child',
        tenant: { connectProfileSlug: 'other-profile' },
        trigger: { id: 'c_start', type: 'subflow' },
        nodes: [{ id: 'c_noop', type: 'noop' }],
        edges: [{ from: 'c_start', port: 'out', to: 'c_noop' }],
      },
    }],
    edges: [{ from: 'start', port: 'out', to: 'sub' }],
  };
  const subRes = validateFlowDefinition(mismatchSubflow, { strict: true });
  assert.equal(subRes.ok, false);
  assert.ok(subRes.findings.some(f => f.rule === 'TENANT_MISMATCH'));

  // Aggregate node limit including for_each bodies matches Rust 200-node cap AND aborts early without evaluating invalid child 202
  const bodyNodes = Array.from({ length: 202 }, (_, i) =>
    i === 201
      ? { id: `n_${i}`, type: 'connect_tool' }
      : { id: `n_${i}`, type: 'noop' },
  );
  const oversizedLoop = {
    schema: 'archway.flows.definition.v1',
    slug: 'oversized-loop',
    title: 'Oversized',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'loop', type: 'for_each', items: { $expr: 'trigger.items' }, body: bodyNodes }],
    edges: [{ from: 'start', port: 'out', to: 'loop' }],
  };
  const overRes = validateFlowDefinition(oversizedLoop, { strict: true });
  assert.equal(overRes.ok, false);
  assert.equal(overRes.findings.length, 1);
  assert.equal(overRes.findings[0]?.rule, 'GRAPH_SIZE');

  // connect_tool requires non-empty string tool name, explicit sideEffects, and affirmative idempotency
  const missingEffectsTool = {
    schema: 'archway.flows.definition.v1',
    slug: 'missing-effects',
    title: 'Missing Effects',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 't', type: 'connect_tool', tool: 'custom_op', schemaHash: `sha256:${'a'.repeat(64)}`, args: {} }],
    edges: [{ from: 'start', port: 'out', to: 't' }],
  };
  const missingRes = validateFlowDefinition(missingEffectsTool, { strict: true });
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.findings.some(f => f.rule === 'MISSING_SIDE_EFFECTS'));

  const missingToolName = {
    ...missingEffectsTool,
    nodes: [{ id: 't', type: 'connect_tool', tool: 123, sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' }, schemaHash: `sha256:${'a'.repeat(64)}`, args: {} }],
  };
  assert.equal(validateFlowDefinition(missingToolName, { strict: true }).ok, false);

  const unannToolSchemas = new Map([
    ['unann_write', { name: 'unann_write', schemaHash: `sha256:${'a'.repeat(64)}`, inputSchema: { type: 'object' }, readOnly: false, idempotent: false }],
  ]);
  const unannIdempRes = validateFlowDefinition(
    {
      ...missingEffectsTool,
      nodes: [{ id: 't', type: 'connect_tool', tool: 'unann_write', sideEffects: 'idempotent', schemaHash: `sha256:${'a'.repeat(64)}`, args: {} }],
    },
    { strict: true, toolSchemas: unannToolSchemas },
  );
  assert.equal(unannIdempRes.ok, false);
  assert.ok(unannIdempRes.findings.some(f => f.rule === 'INVALID_SIDE_EFFECTS'));

  // Authoritative loop-invariant & nested-loop HTTP idempotency key checks (including POST labeled idempotent)
  const loopInvariantPost = {
    schema: 'archway.flows.definition.v1',
    slug: 'loop-idem-check',
    title: 'Loop Idempotency Check',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'outer',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'send',
            type: 'http_request',
            method: 'POST',
            url: 'https://api.example.com/orders',
            sideEffects: 'idempotent',
            idempotencyKey: { $expr: "concat('order:', trigger.id)" },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'outer' }],
  };
  const loopInvRes = validateFlowDefinition(loopInvariantPost, { strict: true });
  assert.equal(loopInvRes.ok, false);
  assert.ok(loopInvRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  const nestedIndexOnly = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-loop-idem-check',
    title: 'Nested Loop Idempotency Check',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'outer',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'inner',
            type: 'for_each',
            items: { $expr: 'loop.item.lines' },
            body: [
              {
                id: 'send_line',
                type: 'http_request',
                method: 'POST',
                url: 'https://api.example.com/lines',
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: "concat('line:', trigger.id, ':', loop.index)" },
              },
            ],
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'outer' }],
  };
  const nestedIdxRes = validateFlowDefinition(nestedIndexOnly, { strict: true });
  assert.equal(nestedIdxRes.ok, false);
  assert.ok(nestedIdxRes.findings.some(f => f.rule === 'NESTED_LOOP_IDEMPOTENCY_KEY'));

  nestedIndexOnly.nodes[0].body[0].body[0].idempotencyKey = { $expr: "concat('line:', trigger.id, ':', loop.item.id)" };
  assert.equal(validateFlowDefinition(nestedIndexOnly, { strict: true }).ok, true);

  // coalesce(trigger.id, loop.item.id) rejected in loop
  const coalesceInvariant = structuredClone(loopInvariantPost);
  coalesceInvariant.nodes[0].body[0].idempotencyKey = { $expr: 'coalesce(trigger.id, loop.item.id)' };
  const coalRes = validateFlowDefinition(coalesceInvariant, { strict: true });
  assert.equal(coalRes.ok, false);
  assert.ok(coalRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  // Statically numeric loop.index rejected as entire key
  const numericKey = structuredClone(loopInvariantPost);
  numericKey.nodes[0].body[0].idempotencyKey = { $expr: 'loop.index' };
  const numRes = validateFlowDefinition(numericKey, { strict: true });
  assert.equal(numRes.ok, false);
  assert.ok(numRes.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));

  // Inline for_each.items with repeated dynamic $expr fields rejected statically
  const repeatedInlineItems = {
    schema: 'archway.flows.definition.v1',
    slug: 'repeated-inline-items',
    title: 'Repeated Inline Items',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: [
          { id: { $expr: 'trigger.account' } },
          { id: { $expr: 'trigger.account' } },
        ],
        body: [
          {
            id: 'send',
            type: 'http_request',
            method: 'POST',
            url: 'https://api.example.com/orders',
            sideEffects: 'non_idempotent',
            idempotencyKey: { $expr: "concat('order:', loop.item.id)" },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  const repRes = validateFlowDefinition(repeatedInlineItems, { strict: true });
  assert.equal(repRes.ok, false);
  assert.ok(repRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  // Distinct non-empty literal objects in inline for_each.items accepted with dynamic trigger component,
  // rejected when key relies solely on literal loop.item.id without dynamic component
  const distinctLiteralItems = structuredClone(repeatedInlineItems);
  distinctLiteralItems.nodes[0].items = [{ id: 'a' }, { id: 'b' }];
  distinctLiteralItems.nodes[0].body[0].idempotencyKey = { $expr: 'loop.item.id' };
  const litOnlyRes = validateFlowDefinition(distinctLiteralItems, { strict: true });
  assert.equal(litOnlyRes.ok, false);
  assert.ok(litOnlyRes.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));
  distinctLiteralItems.nodes[0].body[0].idempotencyKey = { $expr: "concat(trigger.id, ':', loop.item.id)" };
  assert.equal(validateFlowDefinition(distinctLiteralItems, { strict: true }).ok, true);

  // Mixed $expr and literal at same path in inline items rejected statically
  const mixedInlineItems = structuredClone(distinctLiteralItems);
  mixedInlineItems.nodes[0].items = [{ id: { $expr: 'trigger.id' } }, { id: 'a' }, { id: 'b' }];
  const mixedInlineRes = validateFlowDefinition(mixedInlineItems, { strict: true });
  assert.equal(mixedInlineRes.ok, false);
  assert.ok(mixedInlineRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  // Nested loop whose inner items are independent of outer loop rejects inner-only loop.item.id
  const outerIndepNested = {
    schema: 'archway.flows.definition.v1',
    slug: 'outer-indep-nested',
    title: 'Outer Independent Nested Loop',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'outer',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'inner',
            type: 'for_each',
            items: { $expr: 'trigger.lines' },
            body: [
              {
                id: 'send_line',
                type: 'http_request',
                method: 'POST',
                url: 'https://api.example.com/lines',
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: "concat(trigger.id, ':', loop.item.id)" },
              },
            ],
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'outer' }],
  };
  const outerIndepRes = validateFlowDefinition(outerIndepNested, { strict: true });
  assert.equal(outerIndepRes.ok, false);
  assert.ok(outerIndepRes.findings.some(f => f.rule === 'NESTED_LOOP_IDEMPOTENCY_KEY'));

  // Mixed item + after_loop edges rejected with AMBIGUOUS_LOOP_SCOPE
  const mixedScope = {
    schema: 'archway.flows.definition.v1',
    slug: 'mixed-loop-scope',
    title: 'Mixed Loop Scope',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'each', type: 'for_each', items: { $expr: 'trigger.items' } },
      {
        id: 'shared_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/items',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'item', to: 'shared_post' },
      { from: 'each', port: 'after_loop', to: 'shared_post' },
    ],
  };
  const mixedRes = validateFlowDefinition(mixedScope, { strict: true });
  assert.equal(mixedRes.ok, false);
  assert.ok(mixedRes.findings.some(f => f.rule === 'AMBIGUOUS_LOOP_SCOPE'));

  // Embedded & external subflow loop identity, missing pin, and profile mismatch
  const childWriteFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'child-post',
    title: 'Child Post',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'c_start', type: 'subflow' },
    nodes: [
      {
        id: 'c_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/child',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('sub:', trigger.itemId)" },
      },
    ],
    edges: [{ from: 'c_start', port: 'out', to: 'c_post' }],
  };
  const subflowParent = (inputExpr, embedded) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'subflow-loop-parent',
    title: 'Subflow Loop Parent',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          {
            id: 'call_child',
            type: 'subflow',
            flowSlug: 'child-post',
            flowVersionId: 'ver_1',
            input: { itemId: { $expr: inputExpr } },
            ...(embedded ? { definition: childWriteFlow } : {}),
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  });

  // Embedded invariant -> rejected; embedded varying -> accepted
  const embBad = validateFlowDefinition(subflowParent('trigger.id', true), { strict: true });
  assert.equal(embBad.ok, false);
  assert.ok(embBad.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));
  assert.equal(validateFlowDefinition(subflowParent('loop.item.id', true), { strict: true }).ok, true);

  // External invariant -> rejected; external varying -> accepted; missing -> SUBFLOW_NOT_FOUND; profile mismatch -> TENANT_MISMATCH
  const extBad = new PureTsFlowValidator({
    strict: true,
    externalSubflows: { 'child-post:ver_1': childWriteFlow },
  }).validateFlow(subflowParent('trigger.id', false));
  assert.equal(extBad.ok, false);
  assert.ok(extBad.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  const extOk = new PureTsFlowValidator({
    strict: true,
    externalSubflows: { 'child-post:ver_1': childWriteFlow },
  }).validateFlow(subflowParent('loop.item.id', false));
  assert.equal(extOk.ok, true);

  const extMissing = new PureTsFlowValidator({
    strict: true,
    externalSubflows: {},
  }).validateFlow(subflowParent('loop.item.id', false));
  assert.equal(extMissing.ok, false);
  assert.ok(extMissing.findings.some(f => f.rule === 'SUBFLOW_NOT_FOUND'));

  const extWrongProfile = new PureTsFlowValidator({
    strict: true,
    externalSubflows: {
      'child-post:ver_1': { ...childWriteFlow, tenant: { connectProfileSlug: 'other-profile' } },
    },
  }).validateFlow(subflowParent('loop.item.id', false));
  assert.equal(extWrongProfile.ok, false);
  assert.ok(extWrongProfile.findings.some(f => f.rule === 'TENANT_MISMATCH'));

  // Arbitrary in-loop transform step (constant or copied inner loop.index) cannot satisfy loop identity
  const constStepLoop = {
    schema: 'archway.flows.definition.v1',
    slug: 'const-step-loop',
    title: 'Const Step Loop',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          { id: 'pack', type: 'transform', output: { k: 'const' } },
          {
            id: 'post_item',
            type: 'http_request',
            method: 'POST',
            url: 'https://api.example.com/items',
            sideEffects: 'non_idempotent',
            idempotencyKey: { $expr: "concat(trigger.id, ':', steps.pack.output.k)" },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  const constStepRes = validateFlowDefinition(constStepLoop, { strict: true });
  assert.equal(constStepRes.ok, false);
  assert.ok(constStepRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  const nestedStepIdx = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-step-idx',
    title: 'Nested Step Idx',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'outer',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'inner',
            type: 'for_each',
            items: { $expr: 'loop.item.lines' },
            body: [
              { id: 'pack', type: 'transform', output: { idx: { $expr: 'loop.index' } } },
              {
                id: 'post_line',
                type: 'http_request',
                method: 'POST',
                url: 'https://api.example.com/lines',
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: "concat(trigger.id, ':', steps.pack.output.idx)" },
              },
            ],
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'outer' }],
  };
  const nestedStepRes = validateFlowDefinition(nestedStepIdx, { strict: true });
  assert.equal(nestedStepRes.ok, false);
  assert.ok(nestedStepRes.findings.some(f => f.rule === 'NESTED_LOOP_IDEMPOTENCY_KEY'));

  // coalesce(loop.index, loop.item.id) rejected as statically non-string
  const coalNum = structuredClone(loopInvariantPost);
  coalNum.nodes[0].body[0].idempotencyKey = { $expr: 'coalesce(loop.index, loop.item.id)' };
  const coalNumRes = validateFlowDefinition(coalNum, { strict: true });
  assert.equal(coalNumRes.ok, false);
  assert.ok(coalNumRes.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));

  // Non-string / non-$expr idempotencyKey rejected even on read-only GET
  const badGetKey = makeFlow({ method: 'GET', sideEffects: 'none', idempotencyKey: 42 });
  const badGetStrict = validateFlowDefinition(badGetKey, { strict: true });
  assert.equal(badGetStrict.ok, false);
  assert.ok(badGetStrict.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));
  const badGetNonStrict = validateFlowDefinition(badGetKey, { strict: false });
  assert.equal(badGetNonStrict.ok, false);
  assert.ok(badGetNonStrict.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));

  // Non-identity expressions outside loops rejected; mixed trigger + len accepted
  for (const expr of ["coalesce('fixed', trigger.id)", 'str(len(trigger.items))', "concat('key:', int(trigger.count))"]) {
    const res = validateFlowDefinition(
      makeFlow({ method: 'POST', sideEffects: 'non_idempotent', idempotencyKey: { $expr: expr } }),
      { strict: true },
    );
    assert.equal(res.ok, false, expr);
    assert.ok(res.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'), expr);
  }
  assert.equal(
    validateFlowDefinition(
      makeFlow({
        method: 'POST',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat(trigger.id, ':', len(trigger.items))" },
      }),
      { strict: true },
    ).ok,
    true,
  );

  // 4-level x 10-fanout external subflow diamond is memoized and bounded
  const makeLevel = (slug, childSlug) => {
    const nodes = childSlug
      ? Array.from({ length: 10 }, (_, i) => ({
          id: `c_${i}`,
          type: 'subflow',
          flowSlug: childSlug,
          flowVersionId: 'v1',
        }))
      : [{ id: 'leaf', type: 'noop' }];
    const edges = nodes.map(n => ({ from: 'start', port: 'out', to: n.id }));
    return {
      schema: 'archway.flows.definition.v1',
      slug,
      title: slug,
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'subflow' },
      nodes,
      edges,
    };
  };
  const diamondSubflows = {
    'lvl-4:v1': makeLevel('lvl-4', null),
    'lvl-3:v1': makeLevel('lvl-3', 'lvl-4'),
    'lvl-2:v1': makeLevel('lvl-2', 'lvl-3'),
    'lvl-1:v1': makeLevel('lvl-1', 'lvl-2'),
  };
  const diamondValidator = new PureTsFlowValidator({ strict: true, externalSubflows: diamondSubflows });
  let validateCalls = 0;
  const origValidate = diamondValidator.validateFlow.bind(diamondValidator);
  diamondValidator.validateFlow = (...args) => {
    validateCalls += 1;
    return origValidate(...args);
  };
  const diamondRes = diamondValidator.validateFlow(makeLevel('lvl-0', 'lvl-1'));
  assert.equal(diamondRes.ok, true);
  assert.ok(validateCalls <= 5, `expected memoized calls <= 5, got ${validateCalls}`);

  // >200 warnings in child #1 cannot mask an error in child #2
  const warnChildNodes = [{ id: 'w0', type: 'wait', durationSec: 1 }];
  const warnChildEdges = [{ from: 'start', port: 'out', to: 'w0' }];
  for (let i = 0; i < 198; i += 1) {
    warnChildNodes.push({
      id: `b_${i}`,
      type: 'branch',
      condition: { op: 'eq', path: 'trigger.status', value: 'paid' },
    });
    warnChildEdges.push({ from: 'w0', port: 'out', to: `b_${i}` });
  }
  const warnChild = {
    schema: 'archway.flows.definition.v1',
    slug: 'warn-child',
    title: 'Warn Child',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'subflow' },
    nodes: warnChildNodes,
    edges: warnChildEdges,
  };
  const errChild = {
    schema: 'archway.flows.definition.v1',
    slug: 'err-child',
    title: 'Err Child',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'subflow' },
    nodes: [{ id: 'bad_post', type: 'http_request', method: 'POST', url: 'https://api.example.com/x', sideEffects: 'non_idempotent' }],
    edges: [{ from: 'start', port: 'out', to: 'bad_post' }],
  };
  const warnThenErrParent = {
    schema: 'archway.flows.definition.v1',
    slug: 'warn-then-err',
    title: 'Warn Then Err',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'c1', type: 'subflow', flowSlug: 'warn-child', flowVersionId: 'v1' },
      { id: 'c2', type: 'subflow', flowSlug: 'warn-child', flowVersionId: 'v1' },
      { id: 'c3', type: 'subflow', flowSlug: 'err-child', flowVersionId: 'v1' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'c1' },
      { from: 'c1', port: 'out', to: 'c2' },
      { from: 'c2', port: 'out', to: 'c3' },
    ],
  };
  const warnThenErrRes = new PureTsFlowValidator({
    strict: true,
    externalSubflows: { 'warn-child:v1': warnChild, 'err-child:v1': errChild },
  }).validateFlow(warnThenErrParent);
  assert.equal(warnThenErrRes.ok, false);
  assert.ok(warnThenErrRes.findings.some(f => f.severity === 'error'));

  // Memoization distinguishes ["order", "id"] from ["order.id"]
  const nestedOrderChild = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-order-child',
    title: 'Nested Order Child',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'c_start', type: 'subflow' },
    nodes: [
      {
        id: 'c_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/orders',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('ord:', trigger.order.id)" },
      },
    ],
    edges: [{ from: 'c_start', port: 'out', to: 'c_post' }],
  };
  const dottedCollisionParent = {
    schema: 'archway.flows.definition.v1',
    slug: 'dotted-memo-parent',
    title: 'Dotted Memo Parent',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          {
            id: 'call_valid',
            type: 'subflow',
            flowSlug: 'nested-order-child',
            flowVersionId: 'v1',
            input: { order: { id: { $expr: 'loop.item.id' } } },
          },
          {
            id: 'call_dotted_invalid',
            type: 'subflow',
            flowSlug: 'nested-order-child',
            flowVersionId: 'v1',
            input: { 'order.id': { $expr: 'loop.item.id' } },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  const dottedRes = new PureTsFlowValidator({
    strict: true,
    externalSubflows: { 'nested-order-child:v1': nestedOrderChild },
  }).validateFlow(dottedCollisionParent);
  assert.equal(dottedRes.ok, false);
  assert.ok(dottedRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  // Static forwarding of whole object (and coalesce of varying objects) preserves descendant varying paths
  const midForward = (expr) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'mid-forward',
    title: 'Mid Forward',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'm_start', type: 'subflow' },
    nodes: [
      {
        id: 'call_leaf',
        type: 'subflow',
        flowSlug: 'nested-order-child',
        flowVersionId: 'v1',
        input: { order: { $expr: expr } },
      },
    ],
    edges: [{ from: 'm_start', port: 'out', to: 'call_leaf' }],
  });
  const outerFwdParent = {
    schema: 'archway.flows.definition.v1',
    slug: 'outer-fwd',
    title: 'Outer Forward',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          {
            id: 'call_mid',
            type: 'subflow',
            flowSlug: 'mid-forward',
            flowVersionId: 'v1',
            input: {
              order: { id: { $expr: 'loop.item.id' } },
              backup: { id: { $expr: 'loop.item.backupId' } },
            },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  assert.equal(
    new PureTsFlowValidator({
      strict: true,
      externalSubflows: {
        'mid-forward:v1': midForward('trigger.order'),
        'nested-order-child:v1': nestedOrderChild,
      },
    }).validateFlow(outerFwdParent).ok,
    true,
  );
  assert.equal(
    new PureTsFlowValidator({
      strict: true,
      externalSubflows: {
        'mid-forward:v1': midForward('coalesce(trigger.order, trigger.backup)'),
        'nested-order-child:v1': nestedOrderChild,
      },
    }).validateFlow(outerFwdParent).ok,
    true,
  );

  // Prefix-aware coalesce intersection preserves shared descendant when one branch binds whole object and the other binds nested field
  const mixedCoalesceParent = structuredClone(outerFwdParent);
  mixedCoalesceParent.nodes[0].body[0].input = {
    order: { $expr: 'loop.item.order' },
    backup: { id: { $expr: 'loop.item.backupId' } },
  };
  assert.equal(
    new PureTsFlowValidator({
      strict: true,
      externalSubflows: {
        'mid-forward:v1': midForward('coalesce(trigger.order, trigger.backup)'),
        'nested-order-child:v1': nestedOrderChild,
      },
    }).validateFlow(mixedCoalesceParent).ok,
    true,
  );

  // Strict validation rejects misplaced top-level maxPages on http_request
  const misplacedMaxPages = makeFlow({
    method: 'GET',
    sideEffects: 'none',
    pagination: { mode: 'link_header' },
    maxPages: 3,
  });
  const misplacedRes = validateFlowDefinition(misplacedMaxPages, { strict: true });
  assert.equal(misplacedRes.ok, false);
  assert.ok(misplacedRes.findings.some(f => f.rule === 'INVALID_HTTP_PAGINATION'));

  // Strict validation rejects conflicting explicit headers['Idempotency-Key'] vs idempotencyKey
  const conflictHeaderFlow = makeFlow({
    method: 'POST',
    sideEffects: 'non_idempotent',
    headers: { 'Idempotency-Key': { $expr: "concat('other:', trigger.id)" } },
    idempotencyKey: { $expr: 'trigger.id' },
  });
  const conflictHeaderRes = validateFlowDefinition(conflictHeaderFlow, { strict: true });
  assert.equal(conflictHeaderRes.ok, false);
  assert.ok(conflictHeaderRes.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));

  // Subflow caller loop propagates inline-array mixed-field and literal-only exclusions
  const subflowWithChildPost = (items, childKeyExpr) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'subflow-inline-exclusion',
    title: 'Subflow Inline Exclusion',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items,
        body: [
          {
            id: 'call_child',
            type: 'subflow',
            flowVersionId: 'v1',
            input: { itemId: { $expr: 'loop.item.id' }, reqId: { $expr: 'trigger.id' } },
            definition: {
              schema: 'archway.flows.definition.v1',
              slug: 'child-inline-post',
              title: 'Child Inline Post',
              tenant: { connectProfileSlug: 'primary' },
              trigger: { id: 'c_start', type: 'subflow' },
              nodes: [
                {
                  id: 'c_post',
                  type: 'http_request',
                  method: 'POST',
                  url: 'https://api.example.com/child',
                  sideEffects: 'non_idempotent',
                  idempotencyKey: { $expr: childKeyExpr },
                },
              ],
              edges: [{ from: 'c_start', port: 'out', to: 'c_post' }],
            },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  });
  // Mixed $expr + literal item.id passed to subflow must be rejected as LOOP_INVARIANT_IDEMPOTENCY_KEY
  const mixedInlineSubflowRes = validateFlowDefinition(
    subflowWithChildPost([{ id: { $expr: 'trigger.id' } }, { id: 'a' }], "concat(trigger.reqId, ':', trigger.itemId)"),
    { strict: true },
  );
  assert.equal(mixedInlineSubflowRes.ok, false);
  assert.ok(mixedInlineSubflowRes.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'));

  // Literal-only inline item.id passed to subflow cannot supply standalone dynamic identity,
  // but succeeds when combined with dynamic trigger.reqId
  const litOnlyStandaloneSub = validateFlowDefinition(
    subflowWithChildPost([{ id: 'a' }, { id: 'b' }], 'trigger.itemId'),
    { strict: true },
  );
  assert.equal(litOnlyStandaloneSub.ok, false);
  assert.ok(litOnlyStandaloneSub.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY'));
  const litOnlyCombinedSub = validateFlowDefinition(
    subflowWithChildPost([{ id: 'a' }, { id: 'b' }], "concat(trigger.reqId, ':', trigger.itemId)"),
    { strict: true },
  );
  assert.equal(litOnlyCombinedSub.ok, true);

  // Singleton literal inline array [{ id: 'a' }] agrees between static validation and runtime:
  // standalone loop.item.id rejected, concat(trigger.id, ':', loop.item.id) accepted
  const singletonLitFlow = (keyExpr) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'singleton-lit-loop',
    title: 'Singleton Lit Loop',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: [{ id: 'a' }],
        body: [
          {
            id: 'post_one',
            type: 'http_request',
            method: 'POST',
            url: 'https://api.example.com/one',
            sideEffects: 'non_idempotent',
            idempotencyKey: { $expr: keyExpr },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  });
  assert.equal(validateFlowDefinition(singletonLitFlow('loop.item.id'), { strict: true }).ok, false);
  assert.equal(validateFlowDefinition(singletonLitFlow("concat(trigger.id, ':', loop.item.id)"), { strict: true }).ok, true);

  // pagination: null is normalized identically to absent pagination in both strict and legacy modes
  const nullPagFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'null-pag-flow',
    title: 'Null Pagination Flow',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/items',
        paginate: true,
        pagination: null,
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
  };
  assert.equal(validateFlowDefinition(nullPagFlow, { strict: true }).ok, true);
  assert.equal(validateFlowDefinition(nullPagFlow, { strict: true, legacyHttpCompat: true }).ok, true);

  // legacyHttpCompat matches origin/main Rust worker: allows paginate:true on POST with dynamic key
  // and conflicting Idempotency-Key header, while rejecting static string keys on POST
  const legacyPostPaginateFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-post-paginate',
    title: 'Legacy POST Paginate',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post_legacy',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/orders',
        paginate: true,
        headers: { 'Idempotency-Key': 'explicit-hdr' },
        idempotencyKey: { $expr: 'trigger.event_id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_legacy' }],
  };
  assert.equal(validateFlowDefinition(legacyPostPaginateFlow, { strict: true }).ok, false);
  assert.equal(validateFlowDefinition(legacyPostPaginateFlow, { strict: true, legacyHttpCompat: true }).ok, true);

  const staticKeyPostFlow = {
    ...legacyPostPaginateFlow,
    nodes: [
      {
        id: 'post_static',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/orders',
        sideEffects: 'non_idempotent',
        idempotencyKey: 'static-key',
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_static' }],
  };
  // Matches origin/main TS validator: literal non-idempotent key accepted in legacyHttpCompat, rejected in strict
  assert.equal(validateFlowDefinition(staticKeyPostFlow, { strict: true, legacyHttpCompat: true }).ok, true);
  assert.equal(validateFlowDefinition(staticKeyPostFlow, { strict: true }).ok, false);

  // Explicit non-idempotent POST with idempotencyKey:null is rejected in BOTH legacyHttpCompat and strict
  const nullKeyPostFlow = {
    ...staticKeyPostFlow,
    nodes: [{ ...staticKeyPostFlow.nodes[0], idempotencyKey: null }],
  };
  assert.equal(validateFlowDefinition(nullKeyPostFlow, { strict: true, legacyHttpCompat: true }).ok, false);
  assert.equal(validateFlowDefinition(nullKeyPostFlow, { strict: true }).ok, false);

  // GET with paginate:false and pagination:{mode:'none'} matches origin/main in legacyHttpCompat
  const legacyNonePagFlow = {
    ...legacyPostPaginateFlow,
    nodes: [
      {
        id: 'fetch_none',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/items',
        paginate: false,
        pagination: { mode: 'none' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch_none' }],
  };
  assert.equal(validateFlowDefinition(legacyNonePagFlow, { strict: true, legacyHttpCompat: true }).ok, true);
  assert.equal(validateFlowDefinition(legacyNonePagFlow, { strict: true }).ok, false);

  // Loop with 200 inline nodes matches origin/main in legacyHttpCompat, capped in strict
  const loopChildren = Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, type: 'noop' }));
  const loopEdges = Array.from({ length: 199 }, (_, i) => ({ from: `n${i}`, port: 'out', to: `n${i + 1}` }));
  const largeLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-large-loop',
    title: 'Legacy Large Loop',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'loop1',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: { entry: 'n0', nodes: loopChildren, edges: loopEdges },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'loop1' }],
  };
  assert.equal(validateFlowDefinition(largeLoopFlow, { strict: true, legacyHttpCompat: true }).ok, true);
  assert.equal(validateFlowDefinition(largeLoopFlow, { strict: true }).ok, false);

  // legacyHttpCompat preserves origin/main acceptance for GET sideEffects:null, GET idempotencyKey:null,
  // and >64 sequential embedded subflows
  const legacyNullGetFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-null-get',
    title: 'Legacy Null GET',
    tenant: { connectProfileSlug: 'primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/items',
        sideEffects: null,
        idempotencyKey: null,
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
  };
  assert.equal(validateFlowDefinition(legacyNullGetFlow, { strict: true, legacyHttpCompat: true }).ok, true);
  assert.equal(validateFlowDefinition(legacyNullGetFlow, { strict: true }).ok, false);
});
