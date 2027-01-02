#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateFlowDefinition } from '../packages/config/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC_REL_PATH = 'docs/AGENT-FIRST-GUIDE.md';
const DOC_ABS_PATH = path.join(ROOT, DOC_REL_PATH);

const errors = [];

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractFencedCodeBlocks(markdown) {
  const blocks = [];
  const fenceRe = /^```([A-Za-z0-9_-]*)[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
  for (const match of markdown.matchAll(fenceRe)) {
    blocks.push({
      lang: (match[1] ?? '').trim().toLowerCase(),
      body: match[2] ?? '',
      startLine: lineAt(markdown, match.index ?? 0),
    });
  }
  return blocks;
}

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, (m) =>
    m.replace(/[^\n]/g, ' '),
  );
}

async function loadWasmValidator() {
  const entryPath = path.join(ROOT, 'packages/kernel-wasm/dist/index.js');
  const wasmPath = path.join(ROOT, 'packages/kernel-wasm/dist/flows_kernel.wasm');
  if (!existsSync(entryPath) || !existsSync(wasmPath)) {
    return null;
  }
  const mod = await import(pathToFileURL(entryPath).href);
  if (typeof mod.validateFlow !== 'function') {
    return null;
  }
  return mod.validateFlow;
}

function collectApiRoutes() {
  const routes = new Map();
  const addRoute = (routePath, method = '*') => {
    const existing = routes.get(routePath) ?? new Set();
    existing.add(method.toUpperCase());
    routes.set(routePath, existing);
  };

  // 1. apps/api/src/index.ts Hono routes
  const apiIndexPath = path.join(ROOT, 'apps/api/src/index.ts');
  const apiSource = readFileSync(apiIndexPath, 'utf8');
  const constStrings = new Map();
  for (const match of apiSource.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*['"]([^'"]+)['"]/g)) {
    constStrings.set(match[1], match[2]);
  }
  for (const match of apiSource.matchAll(/\bapp\.(get|post|put|patch|delete|all)\(\s*(['"`])([^'"`]+)\2/g)) {
    const method = match[1].toUpperCase();
    let routePath = match[3];
    routePath = routePath.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => constStrings.get(name) ?? `\${${name}}`);
    addRoute(routePath, method);
  }

  // 2. packages/commerce-mcp/src/server.ts routes
  const commerceServerPath = path.join(ROOT, 'packages/commerce-mcp/src/server.ts');
  if (existsSync(commerceServerPath)) {
    const commerceSource = readFileSync(commerceServerPath, 'utf8');
    if (commerceSource.includes("pathname === '/healthz'")) addRoute('/healthz', 'GET');
    if (commerceSource.includes("pathname === '/health'")) addRoute('/health', 'GET');
    if (commerceSource.includes("pathname === '/api/credentials/resolve'")) addRoute('/api/credentials/resolve', 'POST');
    if (commerceSource.includes("pathname !== '/api/mcp'") || commerceSource.includes("pathname === '/api/mcp'")) {
      addRoute('/api/mcp', 'POST');
      addRoute('/api/mcp', 'DELETE');
    }
  }

  // 3. apps/studio/src/app/api/**/route.ts Next.js routes
  const studioApiRoot = path.join(ROOT, 'apps/studio/src/app/api');
  if (existsSync(studioApiRoot)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (entry === 'route.ts' || entry === 'route.js') {
          const relDir = path.relative(studioApiRoot, dir).split(path.sep).filter(Boolean);
          const routePath = `/api/${relDir.join('/')}`;
          const src = readFileSync(full, 'utf8');
          for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
            if (new RegExp(`export\\s+(?:async\\s+)?function\\s+${m}\\b|export\\s+const\\s+${m}\\b`).test(src)) {
              addRoute(routePath, m);
            }
          }
          addRoute(routePath, '*');
        }
      }
    };
    walk(studioApiRoot);
  }

  return routes;
}

function validateAgentWorkerRuntimeContract(flow, blockLine) {
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  const approvalById = new Map(
    nodes
      .filter((n) => isPlainObject(n) && n.type === 'approval' && typeof n.id === 'string')
      .map((n) => [n.id, n]),
  );

  const hasApprovedEdge = (approvalId, targetId) =>
    edges.some((e) => isPlainObject(e) && e.from === approvalId && e.port === 'approved' && e.to === targetId);

  const checkClosedOutputSchema = (node, label) => {
    const schema = node.outputSchema;
    if (
      !isPlainObject(schema) ||
      schema.type !== 'object' ||
      !isPlainObject(schema.properties) ||
      Object.keys(schema.properties).length === 0 ||
      schema.additionalProperties !== false
    ) {
      errors.push(
        `[workflow-schema] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" must declare a closed object outputSchema with properties and additionalProperties: false.`,
      );
    }
  };

  for (const node of nodes) {
    if (!isPlainObject(node)) continue;
    if (node.type === 'agent') {
      const instr = node.instructions;
      const validInstr =
        (typeof instr === 'string' && instr.trim().length > 0) ||
        (isPlainObject(instr) && Object.keys(instr).length === 1 && typeof instr.$expr === 'string' && instr.$expr.trim().length > 0);
      if (!validInstr) {
        errors.push(`[agent-runtime] ${DOC_REL_PATH}:${blockLine}: agent node "${node.id}" requires non-empty instructions.`);
      }
      const timeoutMs =
        typeof node.timeoutMs === 'number'
          ? node.timeoutMs
          : typeof node.timeoutSec === 'number'
            ? node.timeoutSec * 1000
            : typeof node.timeout === 'number'
              ? node.timeout * 1000
              : NaN;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300_000) {
        errors.push(`[agent-runtime] ${DOC_REL_PATH}:${blockLine}: agent node "${node.id}" requires timeoutMs in 100..300000.`);
      }
      checkClosedOutputSchema(node, 'agent');
      if (node.allowGovernedWrites === true) {
        const refExpr = isPlainObject(node.warrantRef) ? node.warrantRef.$expr : null;
        const m = typeof refExpr === 'string' ? /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/.exec(refExpr) : null;
        if (!m || !approvalById.has(m[1])) {
          errors.push(
            `[agent-runtime] ${DOC_REL_PATH}:${blockLine}: agent node "${node.id}" with allowGovernedWrites: true must bind warrantRef to an approval node.`,
          );
        } else if (!hasApprovedEdge(m[1], node.id)) {
          errors.push(
            `[agent-runtime] ${DOC_REL_PATH}:${blockLine}: approval node "${m[1]}" must connect its "approved" port to agent node "${node.id}".`,
          );
        }
      }
    } else if (node.type === 'agent_loop') {
      checkClosedOutputSchema(node, 'agent_loop');
      if (node.mutationPolicy === 'warrant_required' && isPlainObject(node.warrants)) {
        for (const [tool, warrant] of Object.entries(node.warrants)) {
          const refExpr = isPlainObject(warrant) && isPlainObject(warrant.warrantRef) ? warrant.warrantRef.$expr : null;
          const m = typeof refExpr === 'string' ? /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/.exec(refExpr) : null;
          if (!m || !approvalById.has(m[1]) || !hasApprovedEdge(m[1], node.id)) {
            errors.push(
              `[agent-loop-runtime] ${DOC_REL_PATH}:${blockLine}: warranted tool "${tool}" on agent_loop "${node.id}" must be gated by an approval "approved" edge.`,
            );
          }
        }
      }
    }
  }
}

function extractDocumentedRoutes(markdown) {
  const found = [];
  const seen = new Set();

  // Match explicit HTTP method + path: e.g. `POST /v1/flows/:slug/shadow-replay`
  const methodPathRe = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/(?:v1\/|\.well-known\/|llms\.txt\b|healthz\b|api\/)[A-Za-z0-9_.:/-]*)/g;
  for (const match of markdown.matchAll(methodPathRe)) {
    const method = match[1];
    const routePath = match[2].replace(/[),.;]+$/, '');
    const line = lineAt(markdown, match.index ?? 0);
    const key = `${line}:${method}:${routePath}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ method, routePath, line });
    }
  }

  // Match bare route paths in inline code or URLs (e.g. `/.well-known/agent.json`, `/v1/mcp`, `http://127.0.0.1:4101/v1/mcp/agent`)
  const barePathRe = /(?:https?:\/\/[0-9A-Za-z.:-]+|(?<![A-Za-z0-9_:/.-]))(\/(?:v1\/|\.well-known\/|llms\.txt\b|healthz\b|api\/)[A-Za-z0-9_.:/-]*)/g;
  for (const match of markdown.matchAll(barePathRe)) {
    const routePath = match[1].replace(/[),.;"'\]]+$/, '');
    const line = lineAt(markdown, match.index ?? 0);
    const alreadyOnLine = found.some((entry) => entry.line === line && entry.routePath === routePath);
    if (!alreadyOnLine) {
      const key = `${line}:*:${routePath}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ method: null, routePath, line });
      }
    }
  }

  return found;
}

function extractInternalMarkdownLinks(markdown) {
  const scrubbed = stripFencedCodeBlocks(markdown);
  const links = [];
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of scrubbed.matchAll(linkRe)) {
    const rawTarget = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
    if (
      !rawTarget ||
      rawTarget.startsWith('#') ||
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:')
    ) {
      continue;
    }
    const cleanTarget = rawTarget.split('#')[0].split('?')[0];
    if (!cleanTarget) continue;
    links.push({
      target: cleanTarget,
      line: lineAt(scrubbed, match.index ?? 0),
    });
  }
  return links;
}

async function main() {
  if (!existsSync(DOC_ABS_PATH)) {
    console.error(`Missing documentation file: ${DOC_REL_PATH}`);
    process.exit(1);
  }
  const markdown = readFileSync(DOC_ABS_PATH, 'utf8');
  const wasmValidateFlow = await loadWasmValidator();

  // 1. Parse and validate all fenced JSON workflow examples
  const blocks = extractFencedCodeBlocks(markdown);
  const jsonBlocks = blocks.filter((b) => b.lang === 'json');
  let workflowExamplesChecked = 0;
  let sawAgentNode = false;
  let sawAgentLoopNode = false;

  for (const block of jsonBlocks) {
    let parsed;
    try {
      parsed = JSON.parse(block.body);
    } catch (err) {
      errors.push(
        `[json-parse] ${DOC_REL_PATH}:${block.startLine}: fenced \`\`\`json block is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    const isWorkflowExample =
      isPlainObject(parsed) &&
      (Array.isArray(parsed.nodes) ||
        (typeof parsed.schema === 'string' && parsed.schema.startsWith('archway.flows.')) ||
        (Object.hasOwn(parsed, 'version') && Object.hasOwn(parsed, 'nodes')));
    if (!isWorkflowExample) continue;

    workflowExamplesChecked += 1;
    const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    if (nodes.some((n) => isPlainObject(n) && n.type === 'agent')) sawAgentNode = true;
    if (nodes.some((n) => isPlainObject(n) && n.type === 'agent_loop')) sawAgentLoopNode = true;

    const tsResult = validateFlowDefinition(parsed, { strict: true });
    const tsErrors = tsResult.findings.filter((f) => f.severity === 'error');
    if (!tsResult.ok || tsErrors.length > 0) {
      for (const f of tsErrors) {
        errors.push(`[ts-validate] ${DOC_REL_PATH}:${block.startLine}: ${f.rule} at ${f.path}: ${f.message}`);
      }
      if (tsErrors.length === 0) {
        errors.push(`[ts-validate] ${DOC_REL_PATH}:${block.startLine}: validateFlowDefinition returned ok=false.`);
      }
    }

    if (wasmValidateFlow) {
      const wasmResult = await wasmValidateFlow(parsed);
      const wasmErrors = Array.isArray(wasmResult?.errors) ? wasmResult.errors : [];
      if (!wasmResult?.valid || wasmErrors.length > 0) {
        for (const f of wasmErrors) {
          errors.push(
            `[wasm-validate] ${DOC_REL_PATH}:${block.startLine}: ${f.code ?? 'WASM_ERROR'} at ${f.path ?? '$'}: ${f.message ?? JSON.stringify(f)}`,
          );
        }
        if (wasmErrors.length === 0) {
          errors.push(`[wasm-validate] ${DOC_REL_PATH}:${block.startLine}: WASM validateFlow returned valid=false.`);
        }
      }
    }

    validateAgentWorkerRuntimeContract(parsed, block.startLine);
  }

  if (workflowExamplesChecked < 2 || !sawAgentNode || !sawAgentLoopNode) {
    errors.push(
      `[workflow-coverage] ${DOC_REL_PATH}: expected complete validated workflow examples for both "agent" and "agent_loop" (found ${workflowExamplesChecked} workflow examples; agent=${sawAgentNode}, agent_loop=${sawAgentLoopNode}).`,
    );
  }

  // 2. Verify every documented API route exists in apps/api, commerce-mcp, or studio
  const knownRoutes = collectApiRoutes();
  const documentedRoutes = extractDocumentedRoutes(markdown);
  if (documentedRoutes.length === 0) {
    errors.push(`[routes] ${DOC_REL_PATH}: no documented API routes extracted.`);
  }
  for (const { method, routePath, line } of documentedRoutes) {
    const methods = knownRoutes.get(routePath);
    if (!methods) {
      errors.push(`[phantom-route] ${DOC_REL_PATH}:${line}: documented route "${method ? `${method} ` : ''}${routePath}" does not exist in API/MCP/Studio route definitions.`);
    } else if (method && !methods.has(method) && !methods.has('ALL') && !methods.has('*')) {
      errors.push(
        `[route-method] ${DOC_REL_PATH}:${line}: documented route "${method} ${routePath}" is registered only for [${[...methods].sort().join(', ')}].`,
      );
    }
  }

  // 3. Verify every internal Markdown link resolves to an existing file
  const links = extractInternalMarkdownLinks(markdown);
  const docDir = path.dirname(DOC_ABS_PATH);
  for (const { target, line } of links) {
    const resolved = path.resolve(docDir, target);
    if (!existsSync(resolved)) {
      errors.push(`[broken-link] ${DOC_REL_PATH}:${line}: internal Markdown link "${target}" does not resolve to an existing file (${path.relative(ROOT, resolved)}).`);
    }
  }

  if (errors.length > 0) {
    console.error(`docs/AGENT-FIRST-GUIDE.md verification FAILED (${errors.length} issue${errors.length === 1 ? '' : 's'}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `docs/AGENT-FIRST-GUIDE.md verification PASSED: ` +
      `${jsonBlocks.length} JSON blocks parsed, ` +
      `${workflowExamplesChecked} workflow examples validated (TS strict${wasmValidateFlow ? ' + WASM' : ', WASM unavailable'}), ` +
      `${documentedRoutes.length} documented API routes verified, ` +
      `${links.length} internal Markdown links resolved.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
