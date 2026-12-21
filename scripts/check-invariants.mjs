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

export function checkSqlMultiTenancyAndCredentials(sqlDir = path.join(ROOT, 'sql')) {
  const errors = [];
  const files = readdirSync(sqlDir).filter(f => f.endsWith('.sql')).sort();
  const combined = files.map(f => readFileSync(path.join(sqlDir, f), 'utf8')).join('\n');
  const tables = new Set();
  for (const match of combined.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z0-9_]+)/gi)) {
    tables.add(match[1]);
  }
  if (tables.size === 0) errors.push('[sql-rls] No SQL tables found in sql/*.sql.');

  const rlsLoopTables = new Set();
  for (const match of combined.matchAll(/ARRAY\[([^\]]+)\]/g)) {
    const blockStart = Math.max(0, match.index - 200);
    const blockEnd = Math.min(combined.length, match.index + 2400);
    const around = combined.slice(blockStart, blockEnd);
    if (/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(around) && /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(around) && /current_setting\(''app\.org_id'',\s*true\)|current_setting\('app\.org_id',\s*true\)/i.test(around)) {
      for (const name of match[1].matchAll(/'([a-z0-9_]+)'/g)) rlsLoopTables.add(name[1]);
    }
  }

  for (const table of tables) {
    if (rlsLoopTables.has(table)) continue;
    const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hasEnable = new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?${escaped}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(combined);
    const hasForce = new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?${escaped}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(combined);
    const hasPolicy = new RegExp(`CREATE\\s+POLICY\\s+\\S+\\s+ON\\s+(?:public\\.)?${escaped}[\\s\\S]{0,300}current_setting\\('app\\.org_id',\\s*true\\)`, 'i').test(combined);
    if (!hasEnable || !hasForce || !hasPolicy) {
      errors.push(`[sql-rls] Table public.${table} lacks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, or a tenant_isolation policy scoped to current_setting('app.org_id', true). Add it to the RLS loop or an explicit ALTER TABLE/CREATE POLICY block in sql/*.sql.`);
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
