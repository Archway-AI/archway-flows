#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPORAL_MIT_SHA256 = 'cf8fe04521deeb6f99f644570bc8bee71c11dc410dbb72bccfb3a51829860c7b';
const HARD_DISALLOWED_LICENSE = /\b(AGPL|GPL-[23]|SSPL|SUL|BSL-1\.1|ELv2|Commons-Clause)\b/i;
const LGPL_LICENSE = /\bLGPL-[23]\b/i;
const PERMISSIVE_LICENSE = /\b(MIT|Apache-2\.0|BSD-|ISC|0BSD|Unlicense|Zlib|Unicode-3\.0|MPL-2\.0|CDLA-Permissive|BSL-1\.0|CC0-1\.0|CC-BY-4\.0|BlueOak-1\.0\.0|Python-2\.0|WTFPL|Public Domain|OpenSSL|PostgreSQL|LLVM-exception)\b/i;

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git' || entry.name === '.next') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

export function checkNoEnterpriseDirs(root = ROOT) {
  const errors = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git' || entry.name === '.next') continue;
      const full = path.join(dir, entry.name);
      if (!entry.isDirectory()) continue;
      if (entry.name === 'ee' || entry.name === 'enterprise') {
        errors.push(`[oss-only] Forbidden enterprise directory ${path.relative(root, full)}. Keep all code Apache-2.0 open source.`);
      } else {
        stack.push(full);
      }
    }
  }
  return errors;
}

function splitSqlStatements(sql) {
  const statements = [];
  let header = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      header += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      header += ' ';
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      header += "''";
      continue;
    }
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        i = endIdx === -1 ? sql.length : endIdx + tag.length;
        header += '$$';
        continue;
      }
    }
    if (ch === ';') {
      const trimmed = header.trim();
      if (trimmed) statements.push(trimmed);
      header = '';
      i++;
      continue;
    }
    header += ch;
    i++;
  }
  const trailing = header.trim();
  if (trailing) statements.push(trailing);
  return statements;
}

function normalizeSqlFunctionKey(rawName, rawArgs) {
  const name = rawName.replace(/"/g, '').trim().toLowerCase();
  const qualified = name.includes('.') ? name : `public.${name}`;
  const trimmedArgs = rawArgs.trim();
  if (!trimmedArgs) return `${qualified}()`;
  const types = trimmedArgs.split(',').map(part => {
    const cleaned = part
      .replace(/^\s*(?:in|out|inout|variadic)\s+/i, '')
      .replace(/(?:\s+default\b|\s*=)[\s\S]*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    const typeMatch = cleaned.match(
      /(?:double precision|character varying|bit varying|(?:timestamp|time) with(?:out)? time zone|[a-z_][a-z0-9_.]*(?:\s*\([^)]*\))?)(?:\s*\[\s*\])*$/i,
    );
    return (typeMatch ? typeMatch[0] : cleaned).replace(/\s+/g, ' ').trim();
  });
  return `${qualified}(${types.join(', ')})`;
}

function extractSearchPathTokens(stmt) {
  const match = stmt.match(
    /\bSET\s+search_path\s*(?:=|TO)\s*([\s\S]*?)(?=\b(?:AS|LANGUAGE|SECURITY|VOLATILE|STABLE|IMMUTABLE|STRICT|CALLED|RETURNS|COST|ROWS|PARALLEL|SET|RESET|LEAKPROOF|NOT|EXTERNAL|WINDOW|SUPPORT|BEGIN)\b|$)/i,
  );
  if (!match) return null;
  const raw = match[1].trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map(part => part.replace(/["']/g, '').trim().toLowerCase())
    .filter(Boolean);
}

export function checkSqlMultiTenancyAndCredentials(sqlDir = path.join(ROOT, 'sql')) {
  const errors = [];
  const files = readdirSync(sqlDir).filter(f => f.endsWith('.sql') && f !== 'schema.sql').sort();
  const tables = new Set();
  const enabledTables = new Set();
  const forcedTables = new Set();
  const policyKind = new Map();

  for (const file of files) {
    if (file === 'setup-app-role.sql' || file === 'setup-backup-role.sql') continue;
    const text = readFileSync(path.join(sqlDir, file), 'utf8');
    for (const match of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z0-9_]+)/gi)) {
      tables.add(match[1]);
    }
    for (const match of text.matchAll(/ARRAY\[([^\]]+)\]/g)) {
      const blockStart = Math.max(0, match.index - 200);
      const blockEnd = Math.min(text.length, match.index + 3200);
      const around = text.slice(blockStart, blockEnd);
      const names = [...match[1].matchAll(/'([a-z0-9_]+)'/g)].map(m => m[1]);
      if (/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(around)) {
        for (const name of names) enabledTables.add(name);
      }
      if (/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(around)) {
        for (const name of names) forcedTables.add(name);
      }
      const hasLegacyPolicy = /CREATE\s+POLICY\s+[^;]{0,300}current_setting\(''?app\.org_id''?,\s*true\)/i.test(around);
      const hasHelperPolicy = /CREATE\s+POLICY\s+[^;]{0,300}\(\s*SELECT\s+(?:public\.)?archway_org_id\(\)\s*\)/i.test(around);
      if (hasLegacyPolicy) {
        for (const name of names) policyKind.set(name, 'legacy_current_setting');
      } else if (hasHelperPolicy) {
        for (const name of names) policyKind.set(name, 'archway_org_id');
      }
    }
    for (const match of text.matchAll(/ALTER\s+TABLE\s+(?:public\.)?([a-z0-9_]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
      enabledTables.add(match[1]);
    }
    for (const match of text.matchAll(/ALTER\s+TABLE\s+(?:public\.)?([a-z0-9_]+)\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
      forcedTables.add(match[1]);
    }
    for (const match of text.matchAll(/CREATE\s+POLICY\s+\S+\s+ON\s+(?:public\.)?([a-z0-9_]+)([\s\S]{0,400});/gi)) {
      const table = match[1];
      const body = match[2];
      if (/\(\s*SELECT\s+(?:public\.)?archway_org_id\(\)\s*\)/i.test(body) && !/current_setting\(/i.test(body)) {
        policyKind.set(table, 'archway_org_id');
      } else if (/current_setting\(\s*''?app\.org_id''?\s*,\s*true\s*\)/i.test(body)) {
        policyKind.set(table, 'legacy_current_setting');
      }
    }
  }
  if (tables.size === 0) errors.push('[sql-rls] No SQL tables found in sql/*.sql.');

  for (const table of tables) {
    const hasEnable = enabledTables.has(table);
    const hasForce = forcedTables.has(table);
    const kind = policyKind.get(table);
    if (hasEnable && hasForce && kind === 'archway_org_id') continue;
    if (hasEnable && hasForce && kind === 'legacy_current_setting') {
      errors.push(`[sql-rls] Table public.${table} still uses raw current_setting('app.org_id', true) instead of canonical (SELECT public.archway_org_id()). Upgrade its tenant_isolation policy to (SELECT public.archway_org_id()).`);
    } else {
      errors.push(`[sql-rls] Table public.${table} lacks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, or a canonical tenant_isolation policy scoped to (SELECT public.archway_org_id()). Add it to the RLS loop or an explicit ALTER TABLE/CREATE POLICY block in sql/*.sql.`);
    }
  }

  const setupPath = path.join(sqlDir, 'setup-app-role.sql');
  if (!existsSync(setupPath)) {
    errors.push('[sql-role] Missing sql/setup-app-role.sql enforcing NOSUPERUSER NOBYPASSRLS.');
  } else {
    const setupSql = readFileSync(setupPath, 'utf8');
    if (!/NOSUPERUSER\s+NOBYPASSRLS/i.test(setupSql) || !/rolsuper|rolbypassrls/i.test(setupSql)) {
      errors.push('[sql-role] sql/setup-app-role.sql must enforce NOSUPERUSER NOBYPASSRLS and reject privileged attributes.');
    }
    const revokesPublicTemp = /REVOKE\s+TEMPORARY\s+ON\s+DATABASE\b[^\n;]*\bFROM\b[^\n;]*\bPUBLIC\b/i.test(setupSql);
    const revokesRoleTemp = /REVOKE\s+TEMPORARY\s+ON\s+DATABASE\b[^\n;]*\bFROM\b[^\n;]*(?:%I|flows_app)\b/i.test(setupSql);
    if (!revokesPublicTemp || !revokesRoleTemp) {
      errors.push('[sql-role] sql/setup-app-role.sql must revoke TEMPORARY ON DATABASE from PUBLIC and the runtime application role.');
    }
    const grantsHelper = /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.archway_org_id\(\)\s+TO\s+(?:%I|flows_app)\b/i.test(setupSql);
    if (!grantsHelper) {
      errors.push('[sql-role] sql/setup-app-role.sql must grant EXECUTE ON FUNCTION public.archway_org_id() to the runtime application role.');
    }
  }

  const functions = new Map();
  for (const file of files) {
    if (file === 'setup-app-role.sql' || file === 'setup-backup-role.sql') continue;
    const text = readFileSync(path.join(sqlDir, file), 'utf8');
    for (const stmt of splitSqlStatements(text)) {
      const createMatch = stmt.match(/^CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)([\s\S]*)$/i);
      if (createMatch) {
        const isReplace = Boolean(createMatch[1]);
        const key = normalizeSqlFunctionKey(createMatch[2], createMatch[3]);
        const rest = createMatch[4];
        const prev = isReplace ? functions.get(key) : undefined;
        functions.set(key, {
          file,
          securityDefiner: /\bSECURITY\s+DEFINER\b/i.test(rest),
          stable: /\bSTABLE\b/i.test(rest),
          parallelRestricted: /\bPARALLEL\s+RESTRICTED\b/i.test(rest),
          searchPath: extractSearchPathTokens(rest),
          revokedFromPublic: prev?.revokedFromPublic ?? false,
        });
        continue;
      }
      const alterMatch = stmt.match(/^ALTER\s+FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)([\s\S]*)$/i);
      if (alterMatch) {
        const key = normalizeSqlFunctionKey(alterMatch[1], alterMatch[2]);
        const rest = alterMatch[3];
        const entry = functions.get(key) ?? { file, securityDefiner: false, stable: false, parallelRestricted: false, searchPath: null, revokedFromPublic: false };
        if (/\bSECURITY\s+DEFINER\b/i.test(rest)) entry.securityDefiner = true;
        if (/\bSECURITY\s+INVOKER\b/i.test(rest)) entry.securityDefiner = false;
        if (/\bSTABLE\b/i.test(rest)) entry.stable = true;
        if (/\b(?:VOLATILE|IMMUTABLE)\b/i.test(rest)) entry.stable = false;
        if (/\bPARALLEL\s+RESTRICTED\b/i.test(rest)) entry.parallelRestricted = true;
        if (/\bPARALLEL\s+(?:SAFE|UNSAFE)\b/i.test(rest)) entry.parallelRestricted = false;
        if (/\bRESET\s+(?:search_path|ALL)\b/i.test(rest)) entry.searchPath = null;
        const nextSearchPath = extractSearchPathTokens(rest);
        if (nextSearchPath !== null) entry.searchPath = nextSearchPath;
        entry.file = file;
        functions.set(key, entry);
        continue;
      }
      const dropMatch = stmt.match(/^DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i);
      if (dropMatch) {
        functions.delete(normalizeSqlFunctionKey(dropMatch[1], dropMatch[2]));
        continue;
      }
      const revokeMatch = stmt.match(/^REVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s+FROM\s+[\s\S]*\bPUBLIC\b/i);
      if (revokeMatch) {
        const key = normalizeSqlFunctionKey(revokeMatch[1], revokeMatch[2]);
        const entry = functions.get(key);
        if (entry) entry.revokedFromPublic = true;
        continue;
      }
      const grantMatch = stmt.match(/^GRANT\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s+TO\s+[\s\S]*\bPUBLIC\b/i);
      if (grantMatch) {
        const key = normalizeSqlFunctionKey(grantMatch[1], grantMatch[2]);
        const entry = functions.get(key);
        if (entry) entry.revokedFromPublic = false;
      }
    }
  }
  const helperFn = functions.get('public.archway_org_id()');
  if (!helperFn) {
    errors.push('[sql-rls] Missing canonical RLS helper function public.archway_org_id() in sql/*.sql.');
  } else {
    if (!helperFn.stable || helperFn.securityDefiner || !helperFn.parallelRestricted) {
      errors.push(`[sql-rls] public.archway_org_id() (latest in sql/${helperFn.file}) must be STABLE SECURITY INVOKER PARALLEL RESTRICTED.`);
    }
    if (!helperFn.revokedFromPublic) {
      errors.push(`[sql-rls] public.archway_org_id() (latest in sql/${helperFn.file}) must REVOKE ALL/EXECUTE FROM PUBLIC.`);
    }
  }
  for (const [fnSig, meta] of functions) {
    const pinned = Array.isArray(meta.searchPath)
      && meta.searchPath.length === 2
      && meta.searchPath[0] === 'pg_catalog'
      && meta.searchPath[1] === 'pg_temp';
    if (!pinned) {
      const actual = meta.searchPath ? meta.searchPath.join(', ') : '<unset>';
      errors.push(`[sql-search-path] Function ${fnSig} (latest in sql/${meta.file}) must pin SET search_path = pg_catalog, pg_temp (found "${actual}").`);
    }
    if (meta.securityDefiner && !meta.revokedFromPublic) {
      errors.push(`[sql-definer-acl] SECURITY DEFINER function ${fnSig} (latest in sql/${meta.file}) must REVOKE ALL/EXECUTE FROM PUBLIC.`);
    }
  }

  const manifestPath = path.join(sqlDir, 'migrations.json');
  const isRepoSqlDir = path.resolve(sqlDir) === path.resolve(ROOT, 'sql');
  if (isRepoSqlDir && !existsSync(manifestPath)) {
    errors.push('[sql-manifest] Missing sql/migrations.json unified migration manifest.');
  } else if (existsSync(manifestPath)) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`[sql-manifest] Failed to parse sql/migrations.json: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (manifest && Array.isArray(manifest.migrations)) {
      const diskMigrations = files.filter(f => /^\d{4}_/.test(f));
      const declaredFiles = manifest.migrations.map(m => m.file);
      const declaredSet = new Set(declaredFiles);
      const diskSet = new Set(diskMigrations);
      for (const file of diskMigrations) {
        if (!declaredSet.has(file)) errors.push(`[sql-manifest] sql/${file} is not declared in sql/migrations.json.`);
      }
      for (const file of declaredFiles) {
        if (!diskSet.has(file)) errors.push(`[sql-manifest] sql/migrations.json declares missing migration sql/${file}.`);
      }
      let seenConcurrent = false;
      for (const entry of manifest.migrations) {
        if (entry.phase === 'transactional' && seenConcurrent) {
          errors.push(`[sql-manifest] Transactional migration ${entry.file} cannot appear after concurrent phase in sql/migrations.json.`);
        }
        if (entry.phase === 'concurrent') seenConcurrent = true;
        const full = path.join(sqlDir, entry.file);
        if (!existsSync(full)) continue;
        const sqlText = readFileSync(full, 'utf8');
        const concurrentMatches = [...sqlText.matchAll(/CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\b/gi)].map(m => m[1]);
        if (entry.phase === 'concurrent') {
          if (concurrentMatches.length === 0) {
            errors.push(`[sql-manifest] Concurrent migration sql/${entry.file} contains no CREATE INDEX CONCURRENTLY IF NOT EXISTS statements.`);
          } else if (JSON.stringify(entry.indexes ?? []) !== JSON.stringify(concurrentMatches)) {
            errors.push(`[sql-manifest] Concurrent indexes in sql/migrations.json for ${entry.file} drifted from SQL statements.`);
          }
        } else if (/CREATE\s+INDEX\s+CONCURRENTLY\b/i.test(sqlText)) {
          errors.push(`[sql-manifest] Transactional migration sql/${entry.file} contains CREATE INDEX CONCURRENTLY and must use phase "concurrent".`);
        }
      }
      if (isRepoSqlDir) {
        const composePath = path.join(ROOT, 'compose.quickstart.yml');
        if (existsSync(composePath)) {
          const composeText = readFileSync(composePath, 'utf8');
          if (!composeText.includes('/sql/migrations.json') || !composeText.includes("'transactional'") || !composeText.includes("'concurrent'")) {
            errors.push('[sql-manifest] compose.quickstart.yml must execute transactional and concurrent migrations from /sql/migrations.json.');
          }
        }
        const deployReadmePath = path.join(ROOT, 'deploy/single-host/README.md');
        if (existsSync(deployReadmePath)) {
          const deployText = readFileSync(deployReadmePath, 'utf8');
          for (const file of declaredFiles) {
            if (!deployText.includes(`sql/${file}`)) {
              errors.push(`[sql-manifest] deploy/single-host/README.md must list sql/${file}.`);
            }
          }
        }
      }
    }
  }

  const forbiddenColumn = /\b(api_key|access_token|refresh_token|private_key|client_secret|oauth_token|bearer_token|password)\b/i;
  for (const file of files) {
    if (file === 'setup-app-role.sql') continue;
    const text = readFileSync(path.join(sqlDir, file), 'utf8');
    for (const match of text.matchAll(/(?:CREATE\s+TABLE[\s\S]*?\([\s\S]*?\);|ALTER\s+TABLE[^;]*ADD\s+COLUMN[^;]*;)/gi)) {
      const ddl = match[0];
      const bad = ddl.match(forbiddenColumn);
      if (bad && !new RegExp(`\\b${bad[1]}_(?:ref|hash|sha256)\\b`, 'i').test(ddl)) {
        errors.push(`[no-provider-creds] sql/${file} defines potential raw credential column "${bad[1]}". Store third-party credentials in Archway Connect or Console and persist only *_ref or *_hash columns in Flows.`);
      }
    }
  }
  return errors;
}

export function stripRustTestModulesAndComments(source) {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    if (blockDepth === 0 && rest.startsWith('//')) {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? source.length : nl + 1;
      out += '\n';
      continue;
    }
    if (rest.startsWith('/*')) {
      blockDepth++;
      i += 2;
      continue;
    }
    if (blockDepth > 0) {
      if (rest.startsWith('*/')) { blockDepth--; i += 2; }
      else i++;
      continue;
    }
    if (rest.startsWith('"')) {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\') i += 2;
        else i++;
      }
      i++;
      out += '""';
      continue;
    }
    out += source[i++];
  }
  const cfgTestIdx = out.search(/#\[cfg\(test\)\]\s*(?:pub\s+)?mod\s+tests\b/);
  return cfgTestIdx === -1 ? out : out.slice(0, cfgTestIdx);
}

export function checkWorkflowDeterminism(workflowRoot = path.join(ROOT, 'crates/flows-worker/src')) {
  const errors = [];
  const files = [];
  const top = path.join(workflowRoot, 'workflow.rs');
  if (existsSync(top)) files.push(top);
  walkFiles(path.join(workflowRoot, 'workflow'), f => f.endsWith('.rs'), files);

  const forbidden = [
    { re: /\bSystemTime::now\b/, name: 'SystemTime::now', replacement: 'ctx.workflow_time()' },
    { re: /\bInstant::now\b/, name: 'Instant::now', replacement: 'ctx.workflow_time() or a Temporal Activity' },
    { re: /\bOffsetDateTime::now_utc\b/, name: 'OffsetDateTime::now_utc', replacement: 'ctx.workflow_time()' },
    { re: /\b(?:std|tokio)::fs::/, name: 'filesystem I/O', replacement: 'a Temporal Activity in crates/flows-worker/src/activities/' },
    { re: /\breqwest::/, name: 'reqwest HTTP I/O', replacement: 'a Temporal Activity in crates/flows-worker/src/activities/' },
    { re: /\brand::/, name: 'non-deterministic rand', replacement: 'deterministic workflow state or a Temporal Activity' },
    { re: /\bUuid::new_v4\b/, name: 'Uuid::new_v4', replacement: 'deterministic workflow IDs or a Temporal Activity' },
    { re: /\b(?:std|tokio)::(?:net|process)::/, name: 'network or process I/O', replacement: 'a Temporal Activity' },
    { re: /\bstd::env::var\b/, name: 'std::env::var', replacement: 'FlowRunInput fields passed at workflow start' },
    { re: /\btokio::time::sleep\b/, name: 'tokio::time::sleep', replacement: 'ctx.timer(...)' },
  ];

  for (const file of files) {
    const code = stripRustTestModulesAndComments(readFileSync(file, 'utf8'));
    for (const rule of forbidden) {
      if (rule.re.test(code)) {
        errors.push(`[workflow-determinism] ${path.relative(ROOT, file)} uses ${rule.name} inside Temporal workflow code. Replace it with ${rule.replacement}.`);
      }
    }
  }
  return errors;
}

export function checkNpmLicenses(root = ROOT) {
  const errors = [];
  const pnpmRoot = path.join(root, 'node_modules/.pnpm');
  if (!existsSync(pnpmRoot)) {
    return { count: 0, errors: ['[npm-licenses] node_modules/.pnpm is missing; run pnpm install first.'] };
  }
  const seen = new Map();
  for (const entry of readdirSync(pnpmRoot)) {
    const nm = path.join(pnpmRoot, entry, 'node_modules');
    if (!existsSync(nm)) continue;
    for (const pkgEntry of readdirSync(nm)) {
      const dirs = pkgEntry.startsWith('@')
        ? readdirSync(path.join(nm, pkgEntry)).map(sub => path.join(nm, pkgEntry, sub))
        : [path.join(nm, pkgEntry)];
      for (const dir of dirs) {
        const pj = path.join(dir, 'package.json');
        if (!existsSync(pj) || !statSync(pj).isFile()) continue;
        let data;
        try { data = JSON.parse(readFileSync(pj, 'utf8')); } catch { continue; }
        if (!data.name || !data.version) continue;
        const key = `${data.name}@${data.version}`;
        if (seen.has(key)) continue;
        const rawLic = typeof data.license === 'string'
          ? data.license
          : (data.license && data.license.type) || (Array.isArray(data.licenses) ? data.licenses.map(l => l.type || l).join(' OR ') : '');
        seen.set(key, rawLic);
      }
    }
  }
  for (const [pkg, lic] of seen) {
    if (!lic) { errors.push(`[npm-licenses] ${pkg} has no declared license.`); continue; }
    const clauses = lic.split(/\s+OR\s+/i).map(c => c.replace(/[()]/g, '').trim());
    const hasPermissive = clauses.some(c => !HARD_DISALLOWED_LICENSE.test(c) && !LGPL_LICENSE.test(c) && PERMISSIVE_LICENSE.test(c));
    if (hasPermissive) continue;
    if (pkg.startsWith('@img/sharp-libvips-') && LGPL_LICENSE.test(lic) && !HARD_DISALLOWED_LICENSE.test(lic)) continue;
    errors.push(`[npm-licenses] ${pkg} uses disallowed license "${lic}". Replace with a permissive OSS dependency.`);
  }
  return { count: seen.size, errors };
}

export function checkRustLicenses(root = ROOT) {
  const errors = [];
  let raw;
  try {
    raw = execFileSync('cargo', ['metadata', '--format-version', '1'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (err && err.code === 'ENOENT' && process.env.FLOWS_REQUIRE_CARGO !== '1') {
      return { count: null, errors };
    }
    errors.push(`[rust-licenses] cargo metadata failed: ${err instanceof Error ? err.message : String(err)}`);
    return { count: 0, errors };
  }
  const meta = JSON.parse(raw);
  for (const pkg of meta.packages) {
    const lic = pkg.license || '';
    if (lic) {
      const clauses = lic.split(/\s+OR\s+/i).map(c => c.replace(/[()]/g, '').trim());
      const hasPermissive = clauses.some(c => !HARD_DISALLOWED_LICENSE.test(c) && !LGPL_LICENSE.test(c) && PERMISSIVE_LICENSE.test(c));
      if (!hasPermissive) {
        errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} uses disallowed license "${lic}".`);
      }
    } else if (pkg.license_file) {
      const licensePath = path.resolve(path.dirname(pkg.manifest_path), pkg.license_file);
      if (!existsSync(licensePath)) {
        errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} declares license_file "${pkg.license_file}" which does not exist.`);
        continue;
      }
      const sha = createHash('sha256').update(readFileSync(licensePath)).digest('hex');
      if (pkg.name.startsWith('temporalio-')) {
        if (sha !== TEMPORAL_MIT_SHA256) {
          errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} LICENSE.txt SHA-256 ${sha} does not match verified MIT digest ${TEMPORAL_MIT_SHA256}.`);
        }
      } else {
        errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} uses unverified license_file "${pkg.license_file}" (sha256:${sha}) without an SPDX expression.`);
      }
    } else {
      errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} has neither license nor license_file.`);
    }
  }
  return { count: meta.packages.length, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const npm = checkNpmLicenses();
  const rust = checkRustLicenses();
  const allErrors = [
    ...checkNoEnterpriseDirs(),
    ...checkSqlMultiTenancyAndCredentials(),
    ...checkWorkflowDeterminism(),
    ...npm.errors,
    ...rust.errors,
  ];
  if (allErrors.length > 0) {
    for (const msg of allErrors) console.error(msg);
    process.exit(1);
  }
  const rustSummary = rust.count === null ? 'Rust license audit skipped (cargo not on PATH; set FLOWS_REQUIRE_CARGO=1 to require)' : `${rust.count} Rust crates`;
  console.log(`Invariants OK: SQL FORCE RLS + role checks, Temporal workflow determinism, 0 enterprise dirs, ${npm.count} npm packages, ${rustSummary}.`);
}
