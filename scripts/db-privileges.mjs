#!/usr/bin/env node
// Deterministic PG18 ownership and privilege snapshot. Capture after both migration phases.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { applyControlPlaneSchema, createPool } from '../packages/db/dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PRIVILEGES_PATH = path.join(root, 'sql/privileges.json');
const acl = (field, kind, owner) => `(
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'grantor', a.grantor::bigint, 'grantee', a.grantee::bigint,
    'privilege', a.privilege_type, 'grantable', a.is_grantable
  )), '[]'::jsonb)
  FROM aclexplode(COALESCE(${field}, acldefault('${kind}', ${owner}))) a
)`;
const extensionFilter = (catalog, alias) => `NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = '${catalog}'::regclass AND dep.objid = ${alias}.oid AND dep.deptype = 'e')`;

// The caller supplies a single client, and controls its transaction and snapshot.
export async function readPrivileges(client, { appRole, ownerRole }) {
  const q = async (sql, params = []) => (await client.query(sql, params)).rows;
  await requirePG18(client);
  ownerRole ??= (await q('SELECT current_user AS name'))[0].name;
  if (!appRole || !ownerRole || appRole === ownerRole) throw new Error('Distinct known appRole and ownerRole are required');
  const principals = await q('SELECT oid, rolname FROM pg_roles');
  const ownerId = principals.find(r => r.rolname === ownerRole)?.oid;
  const appId = principals.find(r => r.rolname === appRole)?.oid;
  if (!ownerId || !appId) throw new Error('Missing owner or runtime login');
  const names = new Map(principals.map(r => [r.oid, r.rolname]));
  function principal(oid) {
    if (oid === ownerId) return 'flows_owner';
    if (oid === appId) return 'flows_app';
    const name = names.get(oid);
    if (!name || ['flows_owner', 'flows_app', 'PUBLIC'].includes(name)) {
      throw new Error(`Unknown or reserved principal: ${name ?? '<missing>'}`);
    }
    return name;
  }
  const role = await q(`SELECT oid AS name, rolcanlogin AS login, rolsuper AS superuser, rolbypassrls AS bypassrls, rolcreatedb AS createdb, rolcreaterole AS createrole, rolreplication AS replication, rolinherit AS inherit FROM pg_roles WHERE rolname = $1`, [appRole]);
  const owner = await q(`SELECT oid AS name, rolsuper AS superuser, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = $1`, [ownerRole]);
  const memberships = await q(`SELECT m.roleid AS role, m.member AS member, m.grantor AS grantor, m.admin_option AS admin, m.inherit_option AS inherit, m.set_option AS set FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1 ORDER BY pg_get_userbyid(m.roleid) COLLATE "C", pg_get_userbyid(m.member) COLLATE "C"`, [appRole]);
  const roleAccess = await q(`SELECT r.oid AS role, pg_has_role($1, r.oid, 'MEMBER') AS member, pg_has_role($1, r.oid, 'USAGE') AS usage, pg_has_role($1, r.oid, 'SET') AS set FROM pg_roles r WHERE pg_has_role($1, r.oid, 'MEMBER') OR pg_has_role($1, r.oid, 'USAGE') OR pg_has_role($1, r.oid, 'SET') ORDER BY r.rolname COLLATE "C"`, [appRole]);
  const database = await q(`SELECT d.datdba AS owner, d.datacl IS NULL AS acl_null, ${acl('d.datacl','d','d.datdba')} AS acl, has_database_privilege($1, d.oid, 'CONNECT') AS connect, has_database_privilege($1, d.oid, 'CREATE') AS create, has_database_privilege($1, d.oid, 'TEMP') AS temp, has_database_privilege('public', d.oid, 'CONNECT') AS public_connect, has_database_privilege('public', d.oid, 'CREATE') AS public_create, has_database_privilege('public', d.oid, 'TEMP') AS public_temp FROM pg_database d WHERE d.datname = current_database()`, [appRole]);
  const schemas = await q(`SELECT n.nspname AS name, n.nspowner AS owner, n.nspacl IS NULL AS acl_null, ${acl('n.nspacl','n','n.nspowner')} AS acl, has_schema_privilege($1,n.oid,'USAGE') AS usage, has_schema_privilege($1,n.oid,'CREATE') AS create, has_schema_privilege('public',n.oid,'USAGE') AS public_usage, has_schema_privilege('public',n.oid,'CREATE') AS public_create FROM pg_namespace n WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND ${extensionFilter('pg_namespace','n')} ORDER BY n.nspname COLLATE "C"`, [appRole]);
  const relations = await q(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.relowner AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reloptions AS options, c.relacl IS NULL AS acl_null, ${acl('c.relacl',"r",'c.relowner')} AS acl, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p WHERE has_table_privilege($1,c.oid,p) ORDER BY p COLLATE "C") AS effective, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p WHERE has_table_privilege('public',c.oid,p) ORDER BY p COLLATE "C") AS public_effective FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f') AND ${extensionFilter('pg_class','c')} ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`, [appRole]);
  const sequences = await q(`SELECT n.nspname AS schema, c.relname AS name, c.relowner AS owner, c.relacl IS NULL AS acl_null, ${acl('c.relacl','s','c.relowner')} AS acl, ARRAY(SELECT p FROM unnest(ARRAY['USAGE','SELECT','UPDATE']) p WHERE has_sequence_privilege($1,c.oid,p) ORDER BY p COLLATE "C") AS effective, ARRAY(SELECT p FROM unnest(ARRAY['USAGE','SELECT','UPDATE']) p WHERE has_sequence_privilege('public',c.oid,p) ORDER BY p COLLATE "C") AS public_effective FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind = 'S' AND ${extensionFilter('pg_class','c')} ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`, [appRole]);
  const columns = await q(`SELECT n.nspname AS schema, c.relname AS relation, a.attname AS name, a.attacl IS NULL AS acl_null, ${acl('a.attacl','c','c.relowner')} AS acl, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p WHERE has_column_privilege($1,c.oid,a.attnum,p) ORDER BY p COLLATE "C") AS effective, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p WHERE has_column_privilege('public',c.oid,a.attnum,p) ORDER BY p COLLATE "C") AS public_effective FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped AND ${extensionFilter('pg_class','c')} ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", a.attname COLLATE "C"`, [appRole]);
  const routines = await q(`SELECT n.nspname AS schema, p.proname AS name, p.prokind AS kind, oidvectortypes(p.proargtypes) AS arguments, p.proowner AS owner, p.prosecdef AS security_definer, p.proconfig AS config, p.proacl IS NULL AS acl_null, ${acl('p.proacl','f','p.proowner')} AS acl, has_function_privilege($1,p.oid,'EXECUTE') AS execute, has_function_privilege('public',p.oid,'EXECUTE') AS public_execute FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND ${extensionFilter('pg_proc','p')} ORDER BY n.nspname COLLATE "C", p.proname COLLATE "C", oidvectortypes(p.proargtypes) COLLATE "C"`, [appRole]);
  const defaults = await q(`SELECT d.defaclrole AS creator, n.nspname AS schema, d.defaclobjtype AS kind, d.defaclacl IS NULL AS acl_null, ${acl('d.defaclacl','r','d.defaclrole')} AS acl FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE d.defaclnamespace = 0 OR (n.nspname <> 'information_schema' AND n.nspname !~ '^pg_') ORDER BY pg_get_userbyid(d.defaclrole) COLLATE "C", n.nspname COLLATE "C" NULLS FIRST, d.defaclobjtype`, []);
  role[0].name = principal(role[0].name);
  owner[0].name = principal(owner[0].name);
  for (const edge of memberships) {
    edge.role = principal(edge.role);
    edge.member = principal(edge.member);
    edge.grantor = principal(edge.grantor);
  }
  for (const access of roleAccess) access.role = principal(access.role);
  for (const row of defaults) row.creator = principal(row.creator);
  for (const row of [...database, ...schemas, ...relations, ...sequences, ...columns, ...routines, ...defaults]) {
    if ('owner' in row) row.owner = principal(row.owner);
    for (const grant of row.acl) {
      grant.grantor = principal(grant.grantor);
      grant.grantee = grant.grantee === 0 ? 'PUBLIC' : principal(grant.grantee);
    }
    row.acl.sort(byFields('grantee', 'privilege', 'grantor', 'grantable'));
  }
  memberships.sort(byFields('role', 'member', 'grantor'));
  roleAccess.sort(byFields('role'));
  defaults.sort(byFields('creator', 'schema', 'kind'));
  routines.sort(byFields('schema', 'name', 'arguments', 'kind'));
  return { version: 1, role: role[0], owner: owner[0], memberships, roleAccess, database: database[0], schemas, relations, sequences, columns, routines, defaults };
}

function byFields(...fields) {
  return (a, b) => {
    for (const field of fields) {
      if (a[field] === b[field]) continue;
      if (a[field] === null) return -1;
      if (b[field] === null) return 1;
      return a[field] < b[field] ? -1 : 1;
    }
    return 0;
  };
}

export const serializePrivileges = manifest => `${JSON.stringify(manifest, null, 2)}\n`;
export function comparePrivileges(actual, expected) {
  const differences = [];
  const visit = (a, b, location) => {
    if (differences.length >= 8 || JSON.stringify(a) === JSON.stringify(b)) return;
    const mismatch = () => differences.push(`${location}: expected ${JSON.stringify(a) ?? '<missing>'}; actual ${JSON.stringify(b) ?? '<missing>'}`);
    if (Array.isArray(a) !== Array.isArray(b) || typeof a !== typeof b || !a || !b) {
      mismatch();
    } else if (Array.isArray(a)) {
      const key = inventoryKeys[location];
      if (!key || [...a, ...b].some(row => !row || typeof row !== 'object')) return mismatch();
      const left = new Map(a.map(row => [key(row), row]));
      const right = new Map(b.map(row => [key(row), row]));
      const count = differences.length;
      for (const id of new Set([...left.keys(), ...right.keys()])) {
        visit(left.get(id), right.get(id), `${location}.${id}`);
      }
      if (count < 8 && differences.length === count) differences.push(`${location}: inventory order or duplicate changed`);
    } else if (typeof a === 'object') {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) visit(a[key], b[key], `${location}.${key}`);
    } else {
      mismatch();
    }
  };
  const inventoryKeys = {
    'catalog.relations': r => `${r.schema}.${r.name}`,
    'catalog.sequences': r => `${r.schema}.${r.name}`,
    'catalog.columns': c => `${c.schema}.${c.relation}.${c.name}`,
    'catalog.routines': r => `${r.schema}.${r.name}(${r.arguments})`,
    'catalog.schemas': s => s.name,
    'catalog.roleAccess': r => r.role,
    'catalog.memberships': m => `${m.member}.${m.role}.${m.grantor}`,
    'catalog.defaults': d => `${d.creator}.${d.schema ?? '<global>'}.${d.kind}`,
  };
  visit(expected, actual, 'catalog');
  return differences;
}

const tableColumns = {
  fl_audit_log: 'action actor_id actor_role created_at id metadata_json org_id resource_id resource_type summary',
  fl_config_revisions: 'applied_at applied_by content_sha256 id org_id plan_hash revision snapshot_json',
  fl_dedupe_keys: 'created_at dedupe_key expires_at metadata_json org_id scope',
  fl_flow_versions: 'content_sha256 definition_json flow_id id org_id published_at published_by schema_pins_json version_num',
  fl_flows: 'active_version_id created_at description error_flow_id id org_id slug status store_id title updated_at',
  fl_org_quotas: 'max_concurrent_runs max_runs_per_day max_runs_per_month max_steps_per_month org_id updated_at updated_by',
  fl_pinned_data: 'flow_id node_id org_id payload_json updated_at updated_by',
  fl_run_steps: 'attempt duration_ms error_summary finished_at id input_sha256 ledger_action_id ledger_receipt_id node_id org_id output_blob_ref output_json output_sha256 run_record_id started_at status',
  fl_runs: 'cancel_on_withdrawal error_summary finished_at flow_id flow_version_id id is_embedded_child is_error_handler lease_expires_at org_id person_key run_id started_at status trigger_event_id trigger_payload_json workflow_id',
  fl_state_kv: 'expires_at key namespace org_id updated_at value_json',
  fl_trigger_subscriptions: 'created_at enabled event_name filter_ast flow_id flow_version_id id org_id schedule_id subscription_token_hash trigger_kind updated_at webhook_secret_ref',
  fl_usage_meters: 'org_id period_key period_kind runs_started steps_recorded updated_at',
};
const tables = Object.keys(tableColumns).sort();
const approvedColumns = tables.flatMap(table => tableColumns[table].split(' ').map(column => `public.${table}.${column}`)).sort();
const auditInsert = ['id','org_id','actor_id','actor_role','action','resource_type','resource_id','summary','metadata_json'].sort();
const signatures = new Map([
  ['archway_org_id()', false],
  ['fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer)', false],
  ['fl_lookup_subscription_by_token_hash(text)', true],
  ['fl_record_step_usage(text, double precision, integer)', false],
  ['fl_reject_immutable_change()', false],
]);
export function assertPrivilegePolicy(m) {
  const require = (condition, message) => { if (!condition) throw new Error(`Privilege policy: ${message}`); };
  require(m.role?.name === 'flows_app' && m.role.login === true && m.role.inherit === true &&
    ['superuser','bypassrls','createdb','createrole','replication'].every(x => m.role[x] === false), 'runtime role attributes');
  require(m.owner?.name === 'flows_owner' && (m.owner.superuser || m.owner.bypassrls), 'lookup owner must bypass RLS');
  require(m.memberships.length === 0 && isDeepStrictEqual(m.roleAccess, [{ role: 'flows_app', member: true, usage: true, set: true }]), 'runtime role membership');
  require(m.database.owner === 'flows_owner' && m.database.connect && !m.database.create && !m.database.temp && !m.database.public_temp && !m.database.public_create && m.database.acl.every(a => ['PUBLIC','flows_owner','flows_app'].includes(a.grantee) && (a.grantee === 'flows_owner' || !a.grantable)) && !m.database.acl.some(a => a.grantee === 'PUBLIC' && a.privilege === 'TEMPORARY'), 'database owner or access');
  require(m.schemas.length === 1 && m.schemas[0].name === 'public' && m.schemas[0].owner === 'pg_database_owner' && m.schemas[0].usage && !m.schemas[0].create && !m.schemas[0].public_create && m.schemas[0].acl.every(a => ['PUBLIC','flows_app','pg_database_owner'].includes(a.grantee) && (a.grantee === 'pg_database_owner' || !a.grantable)), 'public schema owner or access');
  require(m.defaults.length === 0, 'creator default ACLs');
  require(isDeepStrictEqual(m.relations.map(r => r.name).sort(), tables), 'relation inventory');
  for (const r of m.relations) {
    const grants = r.name === 'fl_audit_log' ? ['SELECT'] : ['fl_flow_versions','fl_config_revisions'].includes(r.name) ? ['INSERT','SELECT'] : ['DELETE','INSERT','SELECT','UPDATE'];
    require(r.schema === 'public' && r.owner === 'flows_owner' && r.rls && r.force_rls && isDeepStrictEqual(r.effective, grants) && r.public_effective.length === 0 && r.acl.every(a => ['flows_owner','flows_app'].includes(a.grantee)), `${r.name} owner, RLS or effective table grants`);
    require(!r.acl.some(a => a.grantee === 'PUBLIC' || (a.grantee === 'flows_app' && a.grantable)), `${r.name} public or grantable access`);
  }
  require(m.sequences.length === 0, 'sequence inventory');
  require(isDeepStrictEqual(m.columns.map(c => `${c.schema}.${c.relation}.${c.name}`).sort(), approvedColumns), 'column inventory');
  for (const c of m.columns) {
    const r = m.relations.find(x => x.name === c.relation);
    const grants = r.effective.filter(x => ['SELECT','INSERT','UPDATE','REFERENCES'].includes(x));
    const insert = c.relation === 'fl_audit_log' && auditInsert.includes(c.name);
    if (insert) grants.push('INSERT');
    const direct = insert ? [{ grantee: 'flows_app', grantor: 'flows_owner', grantable: false, privilege: 'INSERT' }] : [];
    require(c.acl_null === !insert && isDeepStrictEqual(c.effective, grants.sort()) && c.public_effective.length === 0 && isDeepStrictEqual(c.acl, direct), `${c.relation}.${c.name} grants`);
  }
  require(m.routines.length === signatures.size, 'routine inventory');
  for (const r of m.routines) {
    const signature = `${r.name}(${r.arguments})`;
    require(signatures.has(signature) && r.schema === 'public' && r.kind === 'f' && r.owner === 'flows_owner' && r.security_definer === signatures.get(signature) && isDeepStrictEqual(r.config, ['search_path=pg_catalog, pg_temp']), `${signature} owner, mode or path`);
    const trigger = r.name === 'fl_reject_immutable_change';
    require(r.execute && r.public_execute === trigger && r.acl.every(a => ['flows_owner','flows_app', ...(trigger ? ['PUBLIC'] : [])].includes(a.grantee) && (a.grantee === 'flows_owner' || !a.grantable)) && (trigger || !r.acl.some(a => a.grantee === 'PUBLIC' && a.privilege === 'EXECUTE')), `${signature} execute access`);
  }
}

async function requirePG18(client) {
  const { rows } = await client.query("SELECT current_setting('server_version_num')::int AS version");
  if (Math.floor(rows[0].version / 10000) !== 18) throw new Error('PostgreSQL 18 is required');
}

async function requireFreshRole(pool, role) {
  if ((await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount) {
    throw new Error('Fixture role already exists');
  }
}

export async function withFixture(server, db, role, run, url) {
  if (![db, role].every(name => /^[a-z][a-z0-9_]{0,62}$/.test(name))) throw new Error('Invalid fixture name');
  await requirePG18(server);
  await requireFreshRole(server, role);
  const target = new URL(url);
  target.pathname = '/' + db;
  await server.query(`CREATE DATABASE ${db}`);
  let pool;
  let result;
  const errors = [];
  try {
    pool = createPool(target.href, { max: 4 });
    result = await run(pool);
  } catch (error) {
    errors.push(error);
  } finally {
    let createdRole = false;
    try {
      // The setup transaction grants CONNECT directly to its new login before committing.
      const login = await server.query(`
        SELECT 1 FROM pg_database d
        CROSS JOIN LATERAL aclexplode(d.datacl) g
        JOIN pg_roles r ON r.oid = g.grantee
        WHERE d.datname = $1 AND r.rolname = $2 AND g.privilege_type = 'CONNECT'
      `, [db, role]);
      createdRole = login.rowCount === 1;
    } catch (error) {
      errors.push(error);
    }
    const attempt = async action => {
      try { await action(); } catch (error) { errors.push(error); }
    };
    await attempt(() => pool?.end());
    await attempt(() => server.query(`DROP DATABASE ${db}`));
    if (createdRole) await attempt(() => server.query(`DROP ROLE ${role}`));
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Privilege fixture failed', { cause: errors[0] });
  return result;
}

async function capture(pool, appRole) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const manifest = await readPrivileges(client, { appRole });
    assertPrivilegePolicy(manifest);
    await client.query('COMMIT');
    return serializePrivileges(manifest);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function generatePrivilegesSnapshot(url) {
  const suffix = randomBytes(8).toString('hex');
  const role = `flows_priv_role_${suffix}`;
  const server = createPool(url, { max: 2 });
  try {
    return await withFixture(server, `flows_priv_snap_${suffix}`, role, async pool => {
      await applyControlPlaneSchema(pool, { appRole: role, appPassword: randomBytes(24).toString('hex') });
      return capture(pool, role);
    }, url);
  } finally {
    await server.end();
  }
}

async function main([mode, ...args]) {
  if (args.length || !['--write', '--check', '--provision'].includes(mode)) {
    throw new Error('Usage: node scripts/db-privileges.mjs --write | --check | --provision');
  }
  const url = process.env.FLOWS_TEST_DATABASE_URL;
  if (!url) throw new Error('Set FLOWS_TEST_DATABASE_URL to an isolated PG18 test database');
  if (mode === '--write') {
    writeFileSync(PRIVILEGES_PATH, await generatePrivilegesSnapshot(url));
    console.log('Wrote sql/privileges.json');
    return;
  }
  const pool = createPool(url, { max: 1 });
  const raw = process.env.FLOWS_APP_ROLE;
  const appRole = raw?.trim() ? raw : 'flows_app';
  try {
    if (mode === '--provision') {
      const appPassword = process.env.FLOWS_APP_PASSWORD;
      if (!appPassword) throw new Error('Set FLOWS_APP_PASSWORD for provisioning');
      await requirePG18(pool);
      await requireFreshRole(pool, appRole);
      await applyControlPlaneSchema(pool, { appRole, appPassword });
      return;
    }
    const actual = await capture(pool, appRole);
    const expected = readFileSync(PRIVILEGES_PATH, 'utf8');
    if (expected !== actual) {
      const differences = comparePrivileges(JSON.parse(actual), JSON.parse(expected));
      throw new Error(`Privilege snapshot drift:\n${differences.join('\n') || 'Formatting-only difference'}`);
    }
    console.log('Privilege snapshot matches the PostgreSQL 18 target.');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
