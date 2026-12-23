import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyControlPlaneSchema, createPool } from '@archwayai/flows-db';
import {
  LocalDiskBlobStore,
  MAX_BLOB_BYTES,
  computeBlobRef,
  createApp,
  createStaticTokenAuthResolver,
  decodeStrictBase64Blob,
} from '../dist/index.js';

test('LocalDiskBlobStore matches Rust disk layout, supports long org compact digests, and blocks symlinks and corruption', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'flows-blobs-test-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const store = new LocalDiskBlobStore(root);
  const payload = Buffer.from('invoice-pdf-binary-payload-v1');
  const shortOrg = 'org_short_123';
  const ref = await store.put(shortOrg, payload);
  assert.equal(ref.orgId, shortOrg);
  assert.equal(ref.bytes, payload.byteLength);
  assert.equal(ref.storageKey, `${ref.sha256}.blob`);

  const orgHash = createHash('sha256').update(shortOrg).digest('hex');
  const dirStat = await stat(join(root, orgHash));
  assert.equal(dirStat.mode & 0o777, 0o770);
  const blobStat = await stat(join(root, orgHash, `${ref.sha256}.blob`));
  assert.equal(blobStat.mode & 0o777, 0o640);
  const preExistingOrg = 'org_legacy_2750';
  const legacyHash = createHash('sha256').update(preExistingOrg).digest('hex');
  await mkdir(join(root, legacyHash), { recursive: true, mode: 0o750 });
  await chmod(join(root, legacyHash), 0o750);
  await store.put(preExistingOrg, payload);
  assert.equal((await stat(join(root, legacyHash))).mode & 0o777, 0o770);
  const onDisk = await readFile(join(root, orgHash, `${ref.sha256}.blob`));
  assert.deepEqual(onDisk, payload);

  const fetched = await store.get(shortOrg, ref.sha256);
  assert.deepEqual(fetched, payload);
  assert.equal(await store.get('org_other', ref.sha256), null);

  const longOrg = 'org_' + 'a'.repeat(50);
  const longRef = await store.put(longOrg, payload);
  assert.equal(longRef.storageKey, 'v1');
  assert.equal(longRef.sha256.length, 43);
  assert.deepEqual(await store.get(longOrg, longRef.sha256), payload);

  const fakeDigest = 'a'.repeat(64);
  const targetOutside = join(root, 'outside.txt');
  await writeFile(targetOutside, 'secret');
  await symlink(targetOutside, join(root, orgHash, `${fakeDigest}.blob`));
  assert.equal(await store.get(shortOrg, fakeDigest), null);

  await writeFile(join(root, orgHash, `${ref.sha256}.blob`), 'corrupted-bytes');
  assert.equal(await store.get(shortOrg, ref.sha256), null);

  assert.equal(decodeStrictBase64Blob('not!base64'), null);
  assert.equal(decodeStrictBase64Blob(''), null);
  assert.equal(decodeStrictBase64Blob(' YQ== '), null);
  const computed = computeBlobRef(shortOrg, payload);
  assert.equal(computed.sha256, ref.sha256);
});

test('Postgres 18 API: /v1/blobs org isolation + RBAC and /v1/flows/:slug/test-step execution', async (t) => {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const appUrlRaw = process.env.FLOWS_APP_DATABASE_URL;
  const parsedAppUrl = appUrlRaw ? new URL(appUrlRaw) : new URL(adminUrl);
  const appPassword = appUrlRaw
    ? decodeURIComponent(parsedAppUrl.password)
    : (process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026');
  if (!appUrlRaw) {
    parsedAppUrl.username = 'flows_app';
    parsedAppUrl.password = appPassword;
  }
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: 1000 });
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  try {
    const existingRole = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(adminPool, { appPassword });
    }
  } finally {
    await adminPool.end();
  }
  const pool = createPool(parsedAppUrl.toString());
  const blobDir = await mkdtemp(join(tmpdir(), 'flows-api-blobs-'));
  t.after(async () => {
    await pool.end();
    await rm(blobDir, { recursive: true, force: true });
  });

  const orgA = `org_p3a_${randomUUID().slice(0, 8)}`;
  const orgB = `org_p3b_${randomUUID().slice(0, 8)}`;
  const tokAdminA = `tok_adm_a_${randomUUID()}`;
  const tokViewerA = `tok_vw_a_${randomUUID()}`;
  const tokAdminB = `tok_adm_b_${randomUUID()}`;

  const app = createApp({
    pool,
    blobStore: new LocalDiskBlobStore(blobDir),
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin' },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer' },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin' },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-p3-secret',
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
      },
    },
  });

  const hAdminA = { authorization: `Bearer ${tokAdminA}`, 'content-type': 'application/json' };
  const hViewerA = { authorization: `Bearer ${tokViewerA}`, 'content-type': 'application/json' };
  const hAdminB = { authorization: `Bearer ${tokAdminB}`, 'content-type': 'application/json' };

  const bytes = Buffer.from('hello binary attachment');
  const viewerUpload = await app.request('/v1/blobs', {
    method: 'POST',
    headers: hViewerA,
    body: JSON.stringify({ contentBase64: bytes.toString('base64') }),
  });
  assert.equal(viewerUpload.status, 403);

  const uploadRes = await app.request('/v1/blobs', {
    method: 'POST',
    headers: hAdminA,
    body: JSON.stringify({ contentBase64: bytes.toString('base64') }),
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = (await uploadRes.json()) as {
    ok: boolean;
    sha256: string;
    bytes: number;
    blobRef: { $blobRef: { sha256: string; bytes: number; orgId: string; storageKey: string } };
  };
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.bytes, bytes.byteLength);
  assert.equal(uploaded.blobRef.$blobRef.orgId, orgA);

  const downloadA = await app.request(`/v1/blobs/${uploaded.sha256}`, { headers: hViewerA });
  assert.equal(downloadA.status, 200);
  assert.equal(downloadA.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(downloadA.headers.get('cache-control'), 'private, no-store');
  assert.ok(downloadA.headers.get('content-disposition')?.includes('attachment'));
  assert.deepEqual(Buffer.from(await downloadA.arrayBuffer()), bytes);

  const downloadB = await app.request(`/v1/blobs/${uploaded.sha256}`, { headers: hAdminB });
  assert.equal(downloadB.status, 404);

  const oversized = Buffer.alloc(MAX_BLOB_BYTES + 1, 7).toString('base64');
  const tooBigRes = await app.request('/v1/blobs', {
    method: 'POST',
    headers: hAdminA,
    body: JSON.stringify({ contentBase64: oversized }),
  });
  assert.ok(tooBigRes.status === 400 || tooBigRes.status === 413);

  const slug = `step-test-${randomUUID().slice(0, 6)}`;
  const def = {
    schema: 'archway.flows.definition.v1',
    slug,
    title: 'Step test flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'compute', type: 'transform', input: {}, fields: { label: { $expr: 'concat("count:", trigger.count)' } } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'compute' }],
    pinData: { start: { count: 21 } },
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: hAdminA, body: JSON.stringify({ slug, title: 'Step test flow' }) })).status, 201);
  const dupCreate = await app.request('/v1/flows', { method: 'POST', headers: hAdminA, body: JSON.stringify({ slug, title: 'Duplicate slug' }) });
  assert.equal(dupCreate.status, 409);
  assert.equal(((await dupCreate.json()) as { error: string }).error, 'slug_already_exists');
  assert.equal((await app.request(`/v1/flows/${slug}/versions`, { method: 'POST', headers: hAdminA, body: JSON.stringify({ definition: def }) })).status, 201);

  const stepRes = await app.request(`/v1/flows/${slug}/test-step`, {
    method: 'POST',
    headers: hAdminA,
    body: JSON.stringify({ nodeId: 'compute' }),
  });
  assert.equal(stepRes.status, 200);
  const stepJson = (await stepRes.json()) as { ok: boolean; status: string; output: { label: string }; executedExternalWrites: number };
  assert.equal(stepJson.ok, true);
  assert.equal(stepJson.status, 'succeeded');
  assert.equal(stepJson.output.label, 'count:21');
  assert.equal(stepJson.executedExternalWrites, 0);

  const viewerSavedStep = await app.request(`/v1/flows/${slug}/test-step`, {
    method: 'POST',
    headers: hViewerA,
    body: JSON.stringify({ nodeId: 'compute' }),
  });
  assert.equal(viewerSavedStep.status, 200);
  const viewerSavedJson = (await viewerSavedStep.json()) as { ok: boolean; output: { label: string } };
  assert.equal(viewerSavedJson.ok, true);
  assert.equal(viewerSavedJson.output.label, 'count:21');

  const viewerCustomDef = await app.request(`/v1/flows/${slug}/test-step`, {
    method: 'POST',
    headers: hViewerA,
    body: JSON.stringify({ nodeId: 'compute', definition: def }),
  });
  assert.equal(viewerCustomDef.status, 403);

  const crossOrgStep = await app.request(`/v1/flows/${slug}/test-step`, {
    method: 'POST',
    headers: hAdminB,
    body: JSON.stringify({ nodeId: 'compute' }),
  });
  assert.equal(crossOrgStep.status, 404);

  const appNoBlobs = createApp({
    pool,
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin' },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-p3-secret',
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
      },
    },
  });
  const unconfiguredPost = await appNoBlobs.request('/v1/blobs', {
    method: 'POST',
    headers: hAdminA,
    body: JSON.stringify({ contentBase64: bytes.toString('base64') }),
  });
  assert.equal(unconfiguredPost.status, 503);
  assert.equal(((await unconfiguredPost.json()) as { error: string }).error, 'blob_storage_not_configured');
  const unconfiguredGet = await appNoBlobs.request(`/v1/blobs/${uploaded.sha256}`, { headers: hAdminA });
  assert.equal(unconfiguredGet.status, 503);
  assert.equal(((await unconfiguredGet.json()) as { error: string }).error, 'blob_storage_not_configured');
});
