#!/usr/bin/env node
// Deterministic PG18 ownership and privilege snapshot. Capture after both migration phases.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyControlPlaneSchema, createPool } from '../packages/db/dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PRIVILEGES_PATH = path.join(root, 'sql/privileges.json');
const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://postgres:dev@127.0.0.1:54418/postgres';
const acl = (field, kind, owner) => `(SELECT COALESCE(jsonb_agg(jsonb_build_object('grantor', pg_get_userbyid(a.grantor), 'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, 'privilege', a.privilege_type, 'grantable', a.is_grantable) ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C", a.privilege_type COLLATE "C", pg_get_userbyid(a.grantor) COLLATE "C"), '[]'::jsonb) FROM aclexplode(COALESCE(${field}, acldefault('${kind}', ${owner}))) a)`;
const extensionFilter = (catalog, alias) => `NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = '${catalog}'::regclass AND dep.objid = ${alias}.oid AND dep.deptype = 'e')`;

// The caller supplies a single client, and controls its transaction and snapshot.
export async function readPrivileges(client, { appRole, ownerRole }) {
  if (!appRole || !ownerRole || appRole === ownerRole) throw new Error('Distinct known appRole and ownerRole are required');
  const q = async (sql, params = []) => (await client.query(sql, params)).rows;
  const version = await q("SELECT current_setting('server_version_num')::int AS version");
  if (Math.floor(version[0].version / 10000) !== 18) throw new Error('PostgreSQL 18 is required');
  const role = await q(`SELECT rolname AS name, rolcanlogin AS login, rolsuper AS superuser, rolbypassrls AS bypassrls, rolcreatedb AS createdb, rolcreaterole AS createrole, rolreplication AS replication, rolinherit AS inherit FROM pg_roles WHERE rolname = $1`, [appRole]);
  const owner = await q(`SELECT rolname AS name, rolsuper AS superuser, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = $1`, [ownerRole]);
  const memberships = await q(`SELECT pg_get_userbyid(m.roleid) AS role, pg_get_userbyid(m.member) AS member, pg_get_userbyid(m.grantor) AS grantor, m.admin_option AS admin, m.inherit_option AS inherit, m.set_option AS set FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1 ORDER BY pg_get_userbyid(m.roleid) COLLATE "C", pg_get_userbyid(m.member) COLLATE "C"`, [appRole]);
  const roleAccess = await q(`SELECT r.rolname AS role, pg_has_role($1, r.oid, 'MEMBER') AS member, pg_has_role($1, r.oid, 'USAGE') AS usage, pg_has_role($1, r.oid, 'SET') AS set FROM pg_roles r WHERE pg_has_role($1, r.oid, 'MEMBER') OR pg_has_role($1, r.oid, 'USAGE') OR pg_has_role($1, r.oid, 'SET') ORDER BY r.rolname COLLATE "C"`, [appRole]);
  const database = await q(`SELECT pg_get_userbyid(d.datdba) AS owner, d.datacl IS NULL AS acl_null, ${acl('d.datacl','d','d.datdba')} AS acl, has_database_privilege($1, d.oid, 'CONNECT') AS connect, has_database_privilege($1, d.oid, 'CREATE') AS create, has_database_privilege($1, d.oid, 'TEMP') AS temp, has_database_privilege('public', d.oid, 'CONNECT') AS public_connect, has_database_privilege('public', d.oid, 'CREATE') AS public_create, has_database_privilege('public', d.oid, 'TEMP') AS public_temp FROM pg_database d WHERE d.datname = current_database()`, [appRole]);
  const schemas = await q(`SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner, n.nspacl IS NULL AS acl_null, ${acl('n.nspacl','n','n.nspowner')} AS acl, has_schema_privilege($1,n.oid,'USAGE') AS usage, has_schema_privilege($1,n.oid,'CREATE') AS create, has_schema_privilege('public',n.oid,'USAGE') AS public_usage, has_schema_privilege('public',n.oid,'CREATE') AS public_create FROM pg_namespace n WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND ${extensionFilter('pg_namespace','n')} ORDER BY n.nspname COLLATE "C"`, [appRole]);
  const relations = await q(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reloptions AS options, c.relacl IS NULL AS acl_null, ${acl('c.relacl',"r",'c.relowner')} AS acl, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p WHERE has_table_privilege($1,c.oid,p) ORDER BY p COLLATE "C") AS effective, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p WHERE has_table_privilege('public',c.oid,p) ORDER BY p COLLATE "C") AS public_effective FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f') AND ${extensionFilter('pg_class','c')} ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`, [appRole]);
  const sequences = await q(`SELECT n.nspname AS schema, c.relname AS name, pg_get_userbyid(c.relowner) AS owner, c.relacl IS NULL AS acl_null, ${acl('c.relacl','S','c.relowner')} AS acl, ARRAY(SELECT p FROM unnest(ARRAY['USAGE','SELECT','UPDATE']) p WHERE has_sequence_privilege($1,c.oid,p) ORDER BY p COLLATE "C") AS effective, ARRAY(SELECT p FROM unnest(ARRAY['USAGE','SELECT','UPDATE']) p WHERE has_sequence_privilege('public',c.oid,p) ORDER BY p COLLATE "C") AS public_effective FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind = 'S' AND ${extensionFilter('pg_class','c')} ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`, [appRole]);
  const columns = await q(`SELECT n.nspname AS schema, c.relname AS relation, a.attname AS name, a.attacl IS NULL AS acl_null, ${acl('a.attacl','c','c.relowner')} AS acl, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p WHERE has_column_privilege($1,c.oid,a.attnum,p) ORDER BY p COLLATE "C") AS effective, ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p WHERE has_column_privilege('public',c.oid,a.attnum,p) ORDER BY p COLLATE "C") AS public_effective FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped AND ${extensionFilter('pg_class','c')} ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", a.attname COLLATE "C"`, [appRole]);
  const routines = await q(`SELECT n.nspname AS schema, p.proname AS name, p.prokind AS kind, oidvectortypes(p.proargtypes) AS arguments, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer, p.proconfig AS config, p.proacl IS NULL AS acl_null, ${acl('p.proacl','f','p.proowner')} AS acl, has_function_privilege($1,p.oid,'EXECUTE') AS execute, has_function_privilege('public',p.oid,'EXECUTE') AS public_execute FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND ${extensionFilter('pg_proc','p')} ORDER BY n.nspname COLLATE "C", p.proname COLLATE "C", oidvectortypes(p.proargtypes) COLLATE "C"`, [appRole]);
  const defaults = await q(`SELECT pg_get_userbyid(d.defaclrole) AS creator, n.nspname AS schema, d.defaclobjtype AS kind, d.defaclacl IS NULL AS acl_null, ${acl('d.defaclacl','r','d.defaclrole')} AS acl FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE d.defaclnamespace = 0 OR (n.nspname <> 'information_schema' AND n.nspname !~ '^pg_') ORDER BY pg_get_userbyid(d.defaclrole) COLLATE "C", n.nspname COLLATE "C" NULLS FIRST, d.defaclobjtype`, []);
  const normalize = value => {
    if (typeof value === 'string') return value === appRole ? 'flows_app' : value === ownerRole ? 'flows_owner' : value;
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      const normalized = normalize(item);
      if (key === 'acl') normalized.sort((a, b) => {
        for (const field of ['grantee', 'privilege', 'grantor']) {
          if (a[field] < b[field]) return -1;
          if (a[field] > b[field]) return 1;
        }
        return Number(a.grantable) - Number(b.grantable);
      });
      return [key, normalized];
    }));
    return value;
  };
  return normalize({ version: 1, role: role[0] ?? null, owner: owner[0] ?? null, memberships, roleAccess, database: database[0], schemas, relations, sequences, columns, routines, defaults });
}
export const serializePrivileges = manifest => `${JSON.stringify(manifest, null, 2)}\n`;
export function comparePrivileges(actual, expected) {
  const differences = [];
  const visit = (a, b, location) => {
    if (differences.length >= 8 || JSON.stringify(a) === JSON.stringify(b)) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const label = a[i]?.name ?? b[i]?.name ?? a[i]?.relation ?? b[i]?.relation ?? i;
        visit(a[i], b[i], `${location}[${label}]`);
      }
    } else if (a && b && typeof a === 'object' && typeof b === 'object') {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) visit(a[key], b[key], `${location}.${key}`);
    } else {
      differences.push(`${location}: expected ${JSON.stringify(a) ?? '<missing>'}; actual ${JSON.stringify(b) ?? '<missing>'}`);
    }
  };
  visit(expected, actual, 'catalog');
  return differences;
}

const tables = ['fl_flows','fl_flow_versions','fl_trigger_subscriptions','fl_runs','fl_run_steps','fl_state_kv','fl_dedupe_keys','fl_pinned_data','fl_config_revisions','fl_org_quotas','fl_usage_meters','fl_audit_log'].sort();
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
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  require(m.role && m.role.login && m.role.inherit && !['superuser','bypassrls','createdb','createrole','replication'].some(x => m.role[x]), 'runtime role attributes');
  require(m.owner && (m.owner.superuser || m.owner.bypassrls), 'lookup owner must bypass RLS');
  require(m.memberships.length === 0 && m.roleAccess.every(x => x.role === 'flows_app'), 'runtime role membership');
  require(m.database.owner === 'flows_owner' && m.database.connect && !m.database.create && !m.database.temp && !m.database.public_temp && !m.database.public_create && m.database.acl.every(a => ['PUBLIC','flows_owner','flows_app'].includes(a.grantee) && (a.grantee === 'flows_owner' || !a.grantable)) && !m.database.acl.some(a => a.grantee === 'PUBLIC' && a.privilege === 'TEMPORARY'), 'database owner or access');
  require(m.schemas.length === 1 && m.schemas[0].name === 'public' && m.schemas[0].owner === 'pg_database_owner' && m.schemas[0].usage && !m.schemas[0].create && !m.schemas[0].public_create && m.schemas[0].acl.every(a => ['PUBLIC','flows_app','pg_database_owner'].includes(a.grantee) && (a.grantee === 'pg_database_owner' || !a.grantable)), 'public schema owner or access');
  require(m.defaults.length === 0, 'creator default ACLs');
  require(eq(m.relations.map(r => r.name).sort(), tables), 'relation inventory');
  for (const r of m.relations) {
    const grants = r.name === 'fl_audit_log' ? ['SELECT'] : ['fl_flow_versions','fl_config_revisions'].includes(r.name) ? ['INSERT','SELECT'] : ['DELETE','INSERT','SELECT','UPDATE'];
    require(r.schema === 'public' && r.owner === 'flows_owner' && r.rls && r.force_rls && eq(r.effective, grants) && r.public_effective.length === 0 && r.acl.every(a => ['flows_owner','flows_app'].includes(a.grantee)), `${r.name} owner, RLS or effective table grants`);
    require(!r.acl.some(a => a.grantee === 'PUBLIC' || (a.grantee === 'flows_app' && a.grantable)), `${r.name} public or grantable access`);
  }
  require(m.sequences.length === 0, 'sequence inventory');
  for (const c of m.columns) {
    const r = m.relations.find(x => x.name === c.relation);
    const grants = r.effective.filter(x => ['SELECT','INSERT','UPDATE','REFERENCES'].includes(x));
    if (c.relation === 'fl_audit_log' && auditInsert.includes(c.name)) grants.push('INSERT');
    grants.sort();
    require(eq(c.effective, grants) && c.public_effective.length === 0 && c.acl.every(a => ['flows_owner','flows_app'].includes(a.grantee)) && !c.acl.some(a => a.grantee === 'PUBLIC' || (a.grantee === 'flows_app' && a.grantable)), `${c.relation}.${c.name} grants`);
  }
  require(m.routines.length === signatures.size, 'routine inventory');
  for (const r of m.routines) {
    const signature = `${r.name}(${r.arguments})`;
    require(signatures.has(signature) && r.schema === 'public' && r.kind === 'f' && r.owner === 'flows_owner' && r.security_definer === signatures.get(signature) && eq(r.config, ['search_path=pg_catalog, pg_temp']), `${signature} owner, mode or path`);
    const trigger = r.name === 'fl_reject_immutable_change';
    require(r.execute && r.public_execute === trigger && r.acl.every(a => ['flows_owner','flows_app', ...(trigger ? ['PUBLIC'] : [])].includes(a.grantee) && (a.grantee === 'flows_owner' || !a.grantable)) && (trigger || !r.acl.some(a => a.grantee === 'PUBLIC' && a.privilege === 'EXECUTE')), `${signature} execute access`);
  }
}

export async function generatePrivilegesSnapshot(url = adminUrl) {
  const suffix = randomBytes(5).toString('hex');
  const db = `flows_priv_snap_${suffix}`;
  const role = `flows_priv_role_${suffix}`;
  const password = randomBytes(24).toString('hex');
  const server = createPool(url, { max: 2 });
  let pool;
  let created = false;
  try {
    const owner = (await server.query('SELECT current_user AS name')).rows[0].name;
    if ((await server.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount) {
      throw new Error('Generated scratch role already exists');
    }
    await server.query(`CREATE DATABASE ${db}`);
    created = true;
    const target = new URL(url); target.pathname = `/${db}`;
    pool = createPool(target.toString(), { max: 4 });
    await applyControlPlaneSchema(pool, { appRole: role, appPassword: password });
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await readPrivileges(client, { appRole: role, ownerRole: owner });
      assertPrivilegePolicy(result);
      await client.query('COMMIT');
      return serializePrivileges(result);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  } finally {
    await pool?.end();
    if (created) await server.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    if (created) await server.query(`DROP ROLE IF EXISTS ${role}`);
    await server.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv.slice(2);
  if (mode.length !== 1 || !['--write','--check'].includes(mode[0])) throw new Error('Usage: node scripts/db-privileges.mjs --write | --check');
  const actual = await generatePrivilegesSnapshot();
  if (mode[0] === '--write') {
    writeFileSync(PRIVILEGES_PATH, actual);
    console.log('Wrote sql/privileges.json');
  } else {
    const expected = readFileSync(PRIVILEGES_PATH, 'utf8');
    const differences = comparePrivileges(JSON.parse(actual), JSON.parse(expected));
    if (expected !== actual) throw new Error(`Privilege snapshot drift:\n${differences.join('\n')}`);
    console.log('Privilege snapshot matches fresh PostgreSQL 18 bootstrap.');
  }
}
