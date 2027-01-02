#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadBuiltRegistryMetrics(baseRoot = ROOT) {
  const extensionsDistPath = path.join(baseRoot, 'packages', 'extensions', 'dist', 'index.js');
  if (!existsSync(extensionsDistPath)) {
    throw new Error(
      `Built @archwayai/flows-extensions is missing at ${extensionsDistPath}. Run "pnpm run build:js" (or "pnpm build") before running scripts/check-doc-drift.mjs.`,
    );
  }
  const extensionsMod = await import(pathToFileURL(extensionsDistPath).href);
  if (
    typeof extensionsMod.exportTop25ConnectTools !== 'function' ||
    !Array.isArray(extensionsMod.TOP25_CONNECTOR_PACK)
  ) {
    throw new Error(
      `Built @archwayai/flows-extensions at ${extensionsDistPath} must export exportTop25ConnectTools() and TOP25_CONNECTOR_PACK.`,
    );
  }
  const top25Tools = extensionsMod.exportTop25ConnectTools();
  const catalogToolCount = top25Tools.length;
  const catalogProviderCount = extensionsMod.TOP25_CONNECTOR_PACK.length;
  const shopifyEntry = extensionsMod.TOP25_CONNECTOR_PACK.find((entry) => entry.slug === 'shopify');
  const shopifyToolCount = shopifyEntry
    ? shopifyEntry.tools.length
    : top25Tools.filter((tool) => tool.connectorSlug === 'shopify').length;
  const controlPlaneToolCount = Array.isArray(extensionsMod.CONTROL_PLANE_MCP_TOOLS)
    ? extensionsMod.CONTROL_PLANE_MCP_TOOLS.length
    : null;

  let toolCount = catalogToolCount;
  let providerCount = catalogProviderCount;
  let workflowTestedCount = null;
  let contractTestedCount = null;
  let catalogOnlyCount = 0;

  const commerceMcpDistPath = path.join(baseRoot, 'packages', 'commerce-mcp', 'dist', 'index.js');
  if (existsSync(commerceMcpDistPath)) {
    const commerceMcpMod = await import(pathToFileURL(commerceMcpDistPath).href);
    if (
      typeof commerceMcpMod.buildCommerceToolRegistry === 'function' &&
      Array.isArray(commerceMcpMod.BUILTIN_COMMERCE_PROVIDERS)
    ) {
      const registry = commerceMcpMod.buildCommerceToolRegistry({
        host: '127.0.0.1',
        port: 0,
        bearerToken: 'doc-drift-introspection-placeholder',
        mode: 'live',
        demoMode: false,
        timeoutMs: 10_000,
        maxResponseBytes: 1_048_576,
        maxRequestBytes: 1_048_576,
        providers: {},
        openApiPacks: [],
        openApiAuth: {},
        credentials: [],
      });
      toolCount = registry.tools.size;
      providerCount = commerceMcpMod.BUILTIN_COMMERCE_PROVIDERS.length;
      if (Array.isArray(commerceMcpMod.WORKFLOW_TESTED_TOOLS)) {
        workflowTestedCount = commerceMcpMod.WORKFLOW_TESTED_TOOLS.length;
        contractTestedCount = toolCount - workflowTestedCount;
      }
      catalogOnlyCount = catalogToolCount - toolCount;
    }
  }

  return Object.freeze({
    catalogToolCount,
    catalogProviderCount,
    toolCount,
    providerCount,
    shopifyToolCount,
    ecosystemToolCount: toolCount - shopifyToolCount,
    ecosystemProviderCount: providerCount - 1,
    workflowTestedCount,
    contractTestedCount,
    catalogOnlyCount,
    controlPlaneToolCount,
  });
}

export const LIVE_REGISTRY_METRICS = await loadBuiltRegistryMetrics(ROOT);

function countFlowJsonFiles(dirPath) {
  if (!existsSync(dirPath)) return 0;
  return readdirSync(dirPath, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith('.flow.json'),
  ).length;
}

export function resolveLiveCounts(root = ROOT) {
  const isRealRoot = path.resolve(root) === path.resolve(ROOT);
  const resolveFlowCount = (relDir) => {
    const countInRoot = countFlowJsonFiles(path.join(root, relDir));
    if (countInRoot > 0 || isRealRoot) {
      return countInRoot;
    }
    return countFlowJsonFiles(path.join(ROOT, relDir));
  };

  const standaloneExampleCount = resolveFlowCount(path.join('examples', 'standalone'));
  const estateTemplateCount = resolveFlowCount(path.join('examples', 'templates'));
  const extensionStarterCount = resolveFlowCount(path.join('examples', 'extensions'));
  const rootExampleCount = resolveFlowCount('examples');

  if (standaloneExampleCount <= 0 || estateTemplateCount <= 0) {
    throw new Error(
      `Could not resolve live example counts under ${root}: standalone=${standaloneExampleCount}, templates=${estateTemplateCount}.`,
    );
  }

  return Object.freeze({
    ...LIVE_REGISTRY_METRICS,
    standaloneExampleCount,
    estateTemplateCount,
    extensionStarterCount,
    rootExampleCount,
    totalExampleCount:
      standaloneExampleCount + estateTemplateCount + extensionStarterCount + rootExampleCount,
  });
}

export const CHECKED_DOC_FILES = [
  'README.md',
  'docs/AGENT-FIRST-GUIDE.md',
  'docs/MIGRATING-FROM-N8N.md',
  'docs/MIGRATING-FROM-SHOPIFY-FLOW.md',
  'docs/ESTATE-COMPATIBILITY.md',
  'docs/SHOPIFY-QUICKSTART.md',
];

export const OPTIONAL_DOC_FILES = [
  'packages/commerce-mcp/README.md',
  'examples/standalone/README.md',
  'docs/PRODUCTION-READINESS.md',
  'docs/CONNECTOR-AUTHORING.md',
  'DESIGN.md',
];

const GLOBAL_FORBIDDEN_RULES = [
  {
    id: 'stale-tool-count-52',
    pattern: /\b52\s+executable\s+tools\b|\b52-tool\b/i,
    message: `Stale tool count ("52 executable tools" / "52-tool"); must reflect ${LIVE_REGISTRY_METRICS.toolCount} executable tools across ${LIVE_REGISTRY_METRICS.providerCount} built-in providers.`,
  },
  {
    id: 'stale-shopify-count-18',
    pattern: /\bShopify\s+18\b|\b18\s+Shopify\b/i,
    message: `Stale Shopify tool count ("Shopify 18"); must reflect ${LIVE_REGISTRY_METRICS.shopifyToolCount} Shopify Admin 2026-10 tools.`,
  },
  {
    id: 'stale-ledger-required',
    pattern: /external\s+(?:Action\s+)?Ledger\s+is\s+required|requires?\s+a\s+functioning\s+(?:Action\s+)?Ledger|worker\s+still\s+requires\s+Action\s+Ledger\s+settings/i,
    message: 'Stale standalone approvals claim; standalone self-hosting includes built-in HMAC-signed approvals (Action Ledger is optional for standalone).',
  },
  {
    id: 'typo-standalone-hold-filename',
    pattern: /examples\/standalone\/shopify-high-value-hold-slack\.flow\.json/,
    message: 'Typo in standalone hold recipe path; use examples/standalone/shopify-webhook-high-value-hold-slack.flow.json.',
  },
  {
    id: 'nonexistent-vault-key-env',
    pattern: /\bCOMMERCE_MCP_VAULT_KEY\b/,
    message: 'Nonexistent env var COMMERCE_MCP_VAULT_KEY; commerce-mcp reads COMMERCE_MCP_MASTER_KEY.',
  },
  {
    id: 'broken-filter-exec-cli',
    pattern: /pnpm\s+--filter\s+@archwayai\/flows-cli\s+exec\s+archway-flows/,
    message: 'Broken CLI command ("pnpm --filter @archwayai/flows-cli exec archway-flows" fails with command not found and shifts CWD); use "node packages/cli/dist/index.js ..." or "pnpm run flows ..." from the repository root.',
  },
  {
    id: 'premature-production-ready',
    pattern: /production-ready\s+out\s+of\s+the\s+box/i,
    message: 'Avoid premature "production-ready out of the box" wording; use Developer preview / Workflow-tested in CI framing and advise verifying on a Shopify Partners dev store.',
  },
  {
    id: 'ambiguous-webhook-secret-env',
    pattern: /\bARCHWAY_FLOWS_WEBHOOK_SECRET\b/,
    message: 'Do not document ARCHWAY_FLOWS_WEBHOOK_SECRET for per-flow signed webhooks; use token-bound env:ARCHWAY_FLOWS_WH_* references via mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_....',
  },
  {
    id: 'stale-playground-browser-claim',
    pattern: /(?:\/playground[^\n]{0,180}\b(?:in\s+(?:the|your)\s+browser|browser-only)\b|\b(?:in\s+(?:the|your)\s+browser|browser-only)\b[^\n]{0,180}\/playground)/i,
    message: 'Do not describe /playground as running purely "in your browser" / "in the browser" / "browser-only"; disclose that /playground is a stateless Studio playground evaluated server-side at /api/playground/evaluate with Cache-Control: no-store.',
  },
  {
    id: 'unsupported-cli-flows-dry-run',
    pattern: /\bflows\s+dry-run\b/,
    message: 'Unsupported CLI command "flows dry-run"; use "archway-flows test <file> --dry-run --strict" (or "node packages/cli/dist/index.js test <file> --dry-run --strict").',
  },
];

const CANONICAL_ISO4217_ACTIVE_COUNT = 166;
const ISO4217_DIRECT_COUNT_RE = /(?<![-.\w])(\d+)[*`]*\s+(?:active\s+)?ISO[- ]?4217\b/gi;
const ISO4217_CONTEXT_RE = /(?:ISO[- ]?4217|Table\s+A\.1|minor[- ]unit)/i;
const ISO4217_CONTEXT_COUNT_RE =
  /(?<![-.\w])(\d+)[*`]*\s+(?:active\s+)?(?:(?:ISO[- ]?4217|Table\s+A\.1)\s+){0,2}(?:decimal\s+)?(?:currenc(?:y|ies)|(?:currency\s+)?codes|entries)\b/gi;
const ISO4217_LEGACY_161_RE =
  /(?:\b161\b[^\n]{0,80}(?:ISO[- ]?4217|Table\s+A\.1|currenc(?:y|ies)|minor[- ]unit)|(?:ISO[- ]?4217|Table\s+A\.1|currenc(?:y|ies)|minor[- ]unit)[^\n]{0,80}\b161\b)/i;

const BODY_ONLY_HMAC_SOURCE =
  '(?:' +
  '\\b(?:body[- ]only|raw[- ]body(?:\\s+only)?)\\s+[*`]*HMAC-SHA-?256\\b' +
  '|\\bHMAC-SHA-?256[*`]*\\s*\\(\\s*["\'`]?(?:(?:client|webhook|signing|shared)[-_ ]?)?(?:secret|key)["\'`]?\\s*,\\s*["\'`<]?(?:the\\s+)?(?:raw[-_ ]?)?(?:request[-_ ]?)?(?:body|payload|bytes)["\'`>]?\\s*\\)' +
  '|\\bHMAC-SHA-?256[*`]*\\s+(?:over|of|on|using|with)\\s+(?:only\\s+)?(?:the\\s+)?["\'`<]*(?:raw[-_ ]?)?(?:request[-_ ]?)?(?:body|payload|bytes)\\b["\'`>]*(?!\\s*(?:\\+|(?:prefixed\\s+)?with|bound\\s+to|and|including)\\s+(?:the\\s+)?(?:webhook\\s+)?timestamp\\b)' +
  '|\\bsigns?\\s+(?:the\\s+)?(?:raw\\s+)?(?:request\\s+)?(?:body|payload|bytes)\\s+(?:with|using)\\s+[*`]*HMAC-SHA-?256\\b' +
  ')';
const BODY_ONLY_HMAC_RE = new RegExp(BODY_ONLY_HMAC_SOURCE, 'gi');
const RECHARGE_V2_NO_TIMESTAMP_HMAC_RE =
  /\bHMAC-SHA-?256[*`]*[^.\n]{0,60}\b(?:without|no)\s+(?:a\s+)?(?:webhook\s+)?timestamp\b/gi;
const RECHARGE_V2_PLAIN_HMAC_RE = /\bplain\s+[*`]*HMAC-SHA-?256\b/gi;
const RECHARGE_PLAIN_HMAC_RAW_BODY_RE = new RegExp(
  `\\bRecharge\\b(?:(?!\\b(?:Shopify|Loop)\\b|X-Recharge-Webhook-Signature)[^.\\n]){0,120}${BODY_ONLY_HMAC_SOURCE}`,
  'i',
);
const RECHARGE_LEGACY_HEADER_RE = /X-Recharge-Hmac-Sha256/gi;
const RECHARGE_LEGACY_PRE_HMAC_RE = /\blegacy\b[^.\n]{0,60}\bHMAC-SHA-?256\b[^.\n]{0,40}X-Recharge-Hmac-Sha256/i;
const HMAC_SHA256_RE = /\bHMAC-SHA-?256\b/i;
const NEGATED_HMAC_RE = /\b(?:not|never|rather\s+than|instead\s+of)\s+(?:plain\s+)?(?:an?\s+)?(?:body[- ]only\s+)?HMAC-SHA-?256\b/i;
const NEGATED_PREFIX_RE = /\b(?:not|never|rather\s+than|instead\s+of)\s+(?:(?:a|an|plain|only|body[- ]only|raw[- ]body)\s+)*[*`]*$/i;
const TIMESTAMP_MENTION_RE = /\b(?:timestamp|X-Recharge-Webhook-Timestamp)\b|t\s*=\s*<epoch>/i;
const RECHARGE_V2_HEADER_RE = /X-Recharge-Webhook-Signature/i;
const RECHARGE_V2_HEADER_GLOBAL_RE = /X-Recharge-Webhook-Signature/gi;
const NEXT_PROVIDER_OR_HEADER_RE =
  /(?:X-Recharge-Webhook-Signature|\b(?:Shopify|Loop(?:\s+Returns)?|Stripe|GitHub|Linear|Zendesk|Gorgias|Klaviyo|Resend)\b|X-(?!Recharge-Hmac-Sha256)[A-Z][A-Za-z0-9-]+)/i;
const NEXT_PROVIDER_OR_NON_V2_HEADER_RE =
  /(?:X-Recharge-Hmac-Sha256|\b(?:Shopify|Loop(?:\s+Returns)?|Stripe|GitHub|Linear|Zendesk|Gorgias|Klaviyo|Resend)\b|X-(?!Recharge-Webhook-(?:Signature|Timestamp))[A-Z][A-Za-z0-9-]+)/i;

function findUnnegatedMatch(text, regex) {
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, m.index - 40), m.index);
    if (!NEGATED_PREFIX_RE.test(prefix)) {
      return m[0];
    }
  }
  return null;
}

function checkIso4217CountDrift(relPath, content, errors) {
  const flaggedLines = new Set();

  ISO4217_DIRECT_COUNT_RE.lastIndex = 0;
  let match;
  while ((match = ISO4217_DIRECT_COUNT_RE.exec(content)) !== null) {
    const count = Number(match[1]);
    if (count !== CANONICAL_ISO4217_ACTIVE_COUNT) {
      const lineNo = findLineNumber(content, match.index);
      flaggedLines.add(lineNo);
      errors.push(
        `[stale-iso4217-count] ${relPath}:${lineNo}: Stale active ISO-4217 currency precision count (${count}); must reflect the canonical ${CANONICAL_ISO4217_ACTIVE_COUNT} active ISO-4217 Table A.1 decimal codes (excluding retired historical codes like BGN, ANG, HRK, SLL, ZWL) (matched "${match[0].replace(/\s+/g, ' ')}").`,
      );
    }
  }

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (flaggedLines.has(lineNo)) continue;

    if (ISO4217_CONTEXT_RE.test(line)) {
      ISO4217_CONTEXT_COUNT_RE.lastIndex = 0;
      let ctxMatch;
      while ((ctxMatch = ISO4217_CONTEXT_COUNT_RE.exec(line)) !== null) {
        const count = Number(ctxMatch[1]);
        if (count !== CANONICAL_ISO4217_ACTIVE_COUNT) {
          flaggedLines.add(lineNo);
          errors.push(
            `[stale-iso4217-count] ${relPath}:${lineNo}: Stale active ISO-4217 currency precision count (${count}); must reflect the canonical ${CANONICAL_ISO4217_ACTIVE_COUNT} active ISO-4217 Table A.1 decimal codes (excluding retired historical codes like BGN, ANG, HRK, SLL, ZWL) (matched "${ctxMatch[0]}").`,
          );
          break;
        }
      }
    }

    if (!flaggedLines.has(lineNo)) {
      const legacy161 = ISO4217_LEGACY_161_RE.exec(line);
      if (legacy161) {
        flaggedLines.add(lineNo);
        errors.push(
          `[stale-iso4217-count] ${relPath}:${lineNo}: Stale active ISO-4217 currency precision count (161); must reflect the canonical ${CANONICAL_ISO4217_ACTIVE_COUNT} active ISO-4217 Table A.1 decimal codes (excluding retired historical codes like BGN, ANG, HRK, SLL, ZWL) (matched "${legacy161[0]}").`,
        );
      }
    }
  }
}

function splitLogicalBlocks(content) {
  const lines = content.split('\n');
  const blocks = [];
  let current = null;
  let inFence = false;

  const flush = () => {
    if (current) {
      blocks.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^\s*```/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*$/.test(line)) {
      flush();
      continue;
    }
    if (/^\s*(?:#|\|)/.test(line)) {
      flush();
      blocks.push({ startLine: lineNo, text: line });
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      flush();
      current = { startLine: lineNo, text: line };
      continue;
    }
    if (current) {
      current.text += ` ${line.trim()}`;
    } else {
      current = { startLine: lineNo, text: line };
    }
  }
  flush();
  return blocks;
}

function checkRechargeWebhookDrift(relPath, content, errors) {
  const blocks = splitLogicalBlocks(content);
  for (const block of blocks) {
    const sentences = block.text.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      let reportedV2 = false;
      RECHARGE_V2_HEADER_GLOBAL_RE.lastIndex = 0;
      let v2Match;
      while ((v2Match = RECHARGE_V2_HEADER_GLOBAL_RE.exec(sentence)) !== null) {
        const beforeHeader = sentence.slice(0, v2Match.index);
        const afterHeader = sentence.slice(v2Match.index + v2Match[0].length);

        const afterBoundaryIdx = afterHeader.search(NEXT_PROVIDER_OR_NON_V2_HEADER_RE);
        const v2After = afterHeader.slice(
          0,
          afterBoundaryIdx !== -1 ? Math.min(afterBoundaryIdx, 220) : Math.min(afterHeader.length, 220),
        );

        let lastBeforeBoundaryEnd = 0;
        const beforeBoundaryRe = new RegExp(NEXT_PROVIDER_OR_NON_V2_HEADER_RE.source, 'gi');
        let bMatch;
        while ((bMatch = beforeBoundaryRe.exec(beforeHeader)) !== null) {
          lastBeforeBoundaryEnd = bMatch.index + bMatch[0].length;
        }
        const v2Before = beforeHeader.slice(Math.max(lastBeforeBoundaryEnd, beforeHeader.length - 220));
        const v2Clause = `${v2Before}${v2Match[0]}${v2After}`;

        const firstBoundaryIdx = beforeHeader.search(NEXT_PROVIDER_OR_NON_V2_HEADER_RE);
        const sharedPrefix = firstBoundaryIdx !== -1 ? beforeHeader.slice(0, firstBoundaryIdx) : '';

        const v2BadMatch =
          findUnnegatedMatch(v2Before, BODY_ONLY_HMAC_RE) ||
          findUnnegatedMatch(v2After, BODY_ONLY_HMAC_RE) ||
          findUnnegatedMatch(v2Before, RECHARGE_V2_NO_TIMESTAMP_HMAC_RE) ||
          findUnnegatedMatch(v2After, RECHARGE_V2_NO_TIMESTAMP_HMAC_RE) ||
          (!TIMESTAMP_MENTION_RE.test(v2Clause)
            ? findUnnegatedMatch(v2Before, RECHARGE_V2_PLAIN_HMAC_RE) ||
              findUnnegatedMatch(v2After, RECHARGE_V2_PLAIN_HMAC_RE) ||
              (sharedPrefix ? findUnnegatedMatch(sharedPrefix, BODY_ONLY_HMAC_RE) : null)
            : null);

        if (v2BadMatch) {
          errors.push(
            `[stale-recharge-v2-hmac] ${relPath}:${block.startLine}: Recharge V2 (X-Recharge-Webhook-Signature + X-Recharge-Webhook-Timestamp) uses HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>"), not body-only HMAC-SHA256 without timestamp (matched "${v2BadMatch}").`,
          );
          reportedV2 = true;
          break;
        }
      }

      if (!reportedV2) {
        const rawBodyMatch = RECHARGE_PLAIN_HMAC_RAW_BODY_RE.exec(sentence);
        if (rawBodyMatch && !NEGATED_HMAC_RE.test(rawBodyMatch[0])) {
          const ruleId = /\bV2\b/i.test(rawBodyMatch[0]) ? 'stale-recharge-v2-hmac' : 'stale-recharge-legacy-hmac';
          errors.push(
            `[${ruleId}] ${relPath}:${block.startLine}: Do not claim Recharge uses plain HMAC-SHA256 over the raw body; Recharge V2 uses HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>") on X-Recharge-Webhook-Signature + X-Recharge-Webhook-Timestamp, and legacy X-Recharge-Hmac-Sha256 uses SHA-256(clientSecret + rawBody) (matched "${rawBodyMatch[0]}").`,
          );
          continue;
        }
      }

      if (RECHARGE_LEGACY_PRE_HMAC_RE.test(sentence) && !NEGATED_HMAC_RE.test(sentence)) {
        errors.push(
          `[stale-recharge-legacy-hmac] ${relPath}:${block.startLine}: X-Recharge-Hmac-Sha256 is Recharge's legacy SHA-256(clientSecret + rawBody) header, not plain HMAC-SHA256 over the raw body.`,
        );
        continue;
      }

      RECHARGE_LEGACY_HEADER_RE.lastIndex = 0;
      let headerMatch;
      while ((headerMatch = RECHARGE_LEGACY_HEADER_RE.exec(sentence)) !== null) {
        const afterHeader = sentence.slice(headerMatch.index + headerMatch[0].length);
        const boundaryIdx = afterHeader.search(NEXT_PROVIDER_OR_HEADER_RE);
        const endIdx = boundaryIdx !== -1 ? Math.min(boundaryIdx, 140) : Math.min(afterHeader.length, 140);
        const tail = afterHeader.slice(0, endIdx);

        const tailClaimsHmac = HMAC_SHA256_RE.test(tail) && !NEGATED_HMAC_RE.test(tail);
        const sentenceClaimsHmacWithoutV2 =
          HMAC_SHA256_RE.test(sentence) &&
          !RECHARGE_V2_HEADER_RE.test(sentence) &&
          !NEGATED_HMAC_RE.test(sentence);

        if (tailClaimsHmac || sentenceClaimsHmacWithoutV2) {
          errors.push(
            `[stale-recharge-legacy-hmac] ${relPath}:${block.startLine}: X-Recharge-Hmac-Sha256 is Recharge's legacy SHA-256(clientSecret + rawBody) header, not plain HMAC-SHA256 over the raw body; document Recharge V2 (X-Recharge-Webhook-Signature + X-Recharge-Webhook-Timestamp via HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")) alongside legacy X-Recharge-Hmac-Sha256 (SHA-256(clientSecret + rawBody)).`,
          );
          break;
        }
      }
    }
  }
}

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function checkStaleConnectorCountsOnDoc(relPath, content, live, errors) {
  let match;

  // 1. Total executable / built-in commerce tools (e.g., 88 executable tools, 88-tool, 88 built-in commerce tools, 88/88)
  const staleExecToolRe =
    /(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:built-in\s+)?executable\s+(?:commerce\s+)?(?:tools|connectors)\b|(?<![-.\w])(\d+)-tool\b/gi;
  while ((match = staleExecToolRe.exec(content)) !== null) {
    const found = Number(match[1] ?? match[2]);
    if (found !== live.toolCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-executable-tool-count] ${relPath}:${line}: Stale executable tool count (${found}); live registry has ${live.toolCount} executable tools across ${live.providerCount} providers (matched "${match[0]}").`,
      );
    }
  }

  const staleBuiltInToolRe = /(?<![-.\w])[`*]*(\d+)[`*]*\s+built-in\s+(?:commerce\s+)?tools\b/gi;
  while ((match = staleBuiltInToolRe.exec(content)) !== null) {
    const prefix = content.slice(Math.max(0, match.index - 16), match.index);
    if (/\bremaining\s+$/i.test(prefix)) continue;
    const found = Number(match[1]);
    if (found !== live.toolCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-executable-tool-count] ${relPath}:${line}: Stale built-in tool count (${found}); live registry has ${live.toolCount} executable tools across ${live.providerCount} providers (matched "${match[0]}").`,
      );
    }
  }

  const staleToolFractionRe =
    /(?<![-.\w])[`*]*(\d+)\s*\/\s*(\d+)[`*]*\s+(?:Top-25\s+tools|executable\s+commerce\s+connectors)\b|\b100%\s*\((\d+)\s*\/\s*(\d+)\)/gi;
  while ((match = staleToolFractionRe.exec(content)) !== null) {
    const left = Number(match[1] ?? match[3]);
    const right = Number(match[2] ?? match[4]);
    if (left !== live.toolCount || right !== live.toolCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-executable-tool-count] ${relPath}:${line}: Stale tool ratio (${left}/${right}); live registry has ${live.toolCount}/${live.toolCount} executable tools (matched "${match[0]}").`,
      );
    }
  }

  const providerToolHeadingRe = /\((\d+)\s+Providers,\s*(\d+)\s+Tools\)/gi;
  while ((match = providerToolHeadingRe.exec(content)) !== null) {
    const foundProviders = Number(match[1]);
    const foundTools = Number(match[2]);
    const line = findLineNumber(content, match.index);
    if (foundProviders !== live.providerCount) {
      errors.push(
        `[stale-provider-count] ${relPath}:${line}: Stale provider count (${foundProviders}); live registry has ${live.providerCount} built-in providers (matched "${match[0]}").`,
      );
    }
    if (foundTools !== live.toolCount) {
      errors.push(
        `[stale-executable-tool-count] ${relPath}:${line}: Stale tool count (${foundTools}); live registry has ${live.toolCount} executable tools (matched "${match[0]}").`,
      );
    }
  }

  // 2. Built-in providers (25) and ecosystem breakdown (62 across 24 ecosystem providers)
  const staleExecAcrossProvidersRe =
    /(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:built-in\s+(?:(?:executable|commerce)\s+)?|(?:executable|commerce)\s+)tools(?:\s+total)?\s+across\s+(?:all\s+)?[`*]*(\d+)[`*]*\s+(?:built-in\s+)?(?:commerce\s+)?providers\b/gi;
  while ((match = staleExecAcrossProvidersRe.exec(content)) !== null) {
    const foundTools = Number(match[1]);
    const foundProviders = Number(match[2]);
    const line = findLineNumber(content, match.index);
    if (foundTools !== live.toolCount) {
      errors.push(
        `[stale-executable-tool-count] ${relPath}:${line}: Stale tool count (${foundTools}); live registry has ${live.toolCount} executable tools across ${live.providerCount} providers (matched "${match[0]}").`,
      );
    }
    if (foundProviders !== live.providerCount) {
      errors.push(
        `[stale-provider-count] ${relPath}:${line}: Stale provider count (${foundProviders}); live registry has ${live.providerCount} built-in providers (matched "${match[0]}").`,
      );
    }
  }

  const staleTypedProviderRe =
    /(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:built-in\s+(?:commerce\s+)?|commerce\s+)providers\b|\(\s*(\d+)\s+providers\s*,|(?<![-.\w])(\d+)\s+bundled\s+connectors\b/gi;
  while ((match = staleTypedProviderRe.exec(content)) !== null) {
    const foundProviders = Number(match[1] ?? match[2] ?? match[3]);
    if (foundProviders !== live.providerCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-provider-count] ${relPath}:${line}: Stale provider count (${foundProviders}); live registry has ${live.providerCount} built-in providers (matched "${match[0]}").`,
      );
    }
  }

  const legacy12ProvidersRe = /(?<![-.\w])12\s+(?:built-in\s+)?(?:commerce\s+)?providers\b/gi;
  while ((match = legacy12ProvidersRe.exec(content)) !== null) {
    const line = findLineNumber(content, match.index);
    errors.push(
      `[stale-provider-count-12] ${relPath}:${line}: Stale legacy provider count ("${match[0]}"); live registry has ${live.providerCount} built-in providers.`,
    );
  }

  const ecosystemSplitRe = /(?<![-.\w])[`*]*(\d+)[`*]*\s+across\s+[`*]*(\d+)[`*]*\s+ecosystem\s+providers\b/gi;
  while ((match = ecosystemSplitRe.exec(content)) !== null) {
    const foundEcoTools = Number(match[1]);
    const foundEcoProviders = Number(match[2]);
    const line = findLineNumber(content, match.index);
    if (foundEcoTools !== live.ecosystemToolCount) {
      errors.push(
        `[stale-ecosystem-tool-count] ${relPath}:${line}: Stale ecosystem tool count (${foundEcoTools}); live registry has ${live.ecosystemToolCount} ecosystem tools across ${live.ecosystemProviderCount} ecosystem providers (matched "${match[0]}").`,
      );
    }
    if (foundEcoProviders !== live.ecosystemProviderCount) {
      errors.push(
        `[stale-ecosystem-provider-count] ${relPath}:${line}: Stale ecosystem provider count (${foundEcoProviders}); live registry has ${live.ecosystemProviderCount} ecosystem providers (matched "${match[0]}").`,
      );
    }
  }

  // 3. Shopify Admin tools (26) across EVERY occurrence (with or without trailing "tools")
  const staleShopifyToolRe =
    /(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:live\s+)?Shopify\s+Admin(?:\s+(?:GraphQL\s+)?[`*]*2026-10[`*]*)?(?:\s+tools)?\b|(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:live\s+)?Shopify\s+tools\b|\bShopify\s+(\d{1,3})\b(?=\s*(?:\+|,|\)|tools?\b))|\|\s*\*\*Shopify\*\*\s*\|\s*(\d+)\s*\(`shopify_\*`\)/gi;
  while ((match = staleShopifyToolRe.exec(content)) !== null) {
    const foundShopify = Number(match[1] ?? match[2] ?? match[3] ?? match[4]);
    if (foundShopify !== live.shopifyToolCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-shopify-tool-count] ${relPath}:${line}: Stale Shopify tool count (${foundShopify}); live registry has ${live.shopifyToolCount} Shopify tools (matched "${match[0]}").`,
      );
    }
  }

  // 4. Workflow-tested (30), Contract-tested (58), and Cataloged-only (0) counts across ALL docs
  if (live.workflowTestedCount !== null) {
    const staleWorkflowTestedRe =
      /(?<![-.\w])(\d+)\s+Workflow[- ]tested\b|(?<![-.\w])(\d+)\s+built-in\s+connector\s+tools\b|\bcovering\s+(\d+)\s+(?:built-in\s+)?(?:connector\s+)?tools\s+across\s+\d+\s+providers\b/gi;
    while ((match = staleWorkflowTestedRe.exec(content)) !== null) {
      const found = Number(match[1] ?? match[2] ?? match[3]);
      if (found !== live.workflowTestedCount) {
        const line = findLineNumber(content, match.index);
        errors.push(
          `[stale-workflow-tested-count] ${relPath}:${line}: Stale Workflow-tested connector tool count (${found}); live registry has ${live.workflowTestedCount} Workflow-tested tools (matched "${match[0]}").`,
        );
      }
    }
  }

  if (live.contractTestedCount !== null) {
    const staleContractTestedRe =
      /(?<![-.\w])(\d+)\s+Contract[- ]tested\b|\bremaining\s+(\d+)\s+built-in(?:\s+commerce\s+MCP)?\s+tools\b/gi;
    while ((match = staleContractTestedRe.exec(content)) !== null) {
      const found = Number(match[1] ?? match[2]);
      if (found !== live.contractTestedCount) {
        const line = findLineNumber(content, match.index);
        errors.push(
          `[stale-contract-tested-count] ${relPath}:${line}: Stale Contract-tested tool count (${found}); live registry has ${live.contractTestedCount} Contract-tested tools (matched "${match[0]}").`,
        );
      }
    }
  }

  if (live.catalogOnlyCount !== null) {
    const staleCatalogOnlyRe = /(?<![-.\w])[`*]*(\d+)[`*]*\s+Catalog(?:ed)?-only(?:\s+(?:stubs|tools))?\b/gi;
    while ((match = staleCatalogOnlyRe.exec(content)) !== null) {
      const found = Number(match[1]);
      if (found !== live.catalogOnlyCount) {
        const line = findLineNumber(content, match.index);
        errors.push(
          `[stale-catalog-only-count] ${relPath}:${line}: Stale Cataloged-only count (${found}); live registry has ${live.catalogOnlyCount} Cataloged-only tools (matched "${match[0]}").`,
        );
      }
    }
  }

  // 5. Standalone recipes / examples / workflows (10) across ALL docs (without matching "Plus 5 more standalone recipes")
  const staleStandaloneRe =
    /(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:ready-to-run\s+(?:(?:standalone|self-hosted|OSS|merchant|commerce|Shopify)\s+)*(?:webhook\s+)?(?:recipes|examples|workflows)|standalone\s+(?:(?:self-hosted|OSS|merchant|commerce|Shopify|`\.flow\.json`)\s+)*(?:webhook\s+)?(?:recipes|examples|workflows))\b|(?<![-.\w])[`*]*(\d+)[`*]*\s+standalone(?=\s+(?:in\s+`examples\/standalone\/`|\+))|(?<![-.\w])(\d+)-workflow\s+Node\s+harness\b/gi;
  while ((match = staleStandaloneRe.exec(content)) !== null) {
    const found = Number(match[1] ?? match[2] ?? match[3]);
    if (found !== live.standaloneExampleCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-standalone-example-count] ${relPath}:${line}: Stale standalone example/recipe count (${found}); examples/standalone/ contains ${live.standaloneExampleCount} .flow.json files (matched "${match[0]}").`,
      );
    }
  }

  const staleStandaloneFractionRe = /(?<![-.\w])[`*]*(\d+)\s*\/\s*(\d+)[`*]*\s+standalone\b/gi;
  while ((match = staleStandaloneFractionRe.exec(content)) !== null) {
    const left = Number(match[1]);
    const right = Number(match[2]);
    if (left !== live.standaloneExampleCount || right !== live.standaloneExampleCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-standalone-example-count] ${relPath}:${line}: Stale standalone parity ratio (${left}/${right}); examples/standalone/ contains ${live.standaloneExampleCount} .flow.json files (matched "${match[0]}").`,
      );
    }
  }

  if (relPath === 'examples/standalone/README.md') {
    const standaloneAllRecipesRe = /\ball\s+(\d+)\s+recipes\b/gi;
    while ((match = standaloneAllRecipesRe.exec(content)) !== null) {
      const found = Number(match[1]);
      if (found !== live.standaloneExampleCount) {
        const line = findLineNumber(content, match.index);
        errors.push(
          `[stale-standalone-example-count] ${relPath}:${line}: Stale standalone recipe count (${found}); examples/standalone/ contains ${live.standaloneExampleCount} .flow.json files (matched "${match[0]}").`,
        );
      }
    }
  }

  // 6. Paired estate starter templates (18) across ALL docs
  const staleEstateTemplateRe =
    /(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:paired\s+(?:Archway\s+)?(?:estate\s+)?(?:starter\s+)?templates|estate\s+(?:starter\s+)?templates|multi-app\s+templates)\b|(?<![-.\w])[`*]*(\d+)[`*]*\s+(?:[A-Za-z-]+\s+){0,4}templates(?=\s*(?:\(`examples\/templates\/|in\s+`examples\/templates\/))/gi;
  while ((match = staleEstateTemplateRe.exec(content)) !== null) {
    const found = Number(match[1] ?? match[2]);
    if (found !== live.estateTemplateCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-estate-template-count] ${relPath}:${line}: Stale paired estate template count (${found}); examples/templates/ contains ${live.estateTemplateCount} .flow.json files (matched "${match[0]}").`,
      );
    }
  }

  // 7. Total shipped / repository examples (32) across ALL docs
  const staleTotalExamplesFractionRe = /(?<![-.\w])[`*]*(\d+)\s*\/\s*(\d+)[`*]*\s+(?:repository\s+|shipped\s+)?examples\b/gi;
  while ((match = staleTotalExamplesFractionRe.exec(content)) !== null) {
    const left = Number(match[1]);
    const right = Number(match[2]);
    if (left !== live.totalExampleCount || right !== live.totalExampleCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-total-example-count] ${relPath}:${line}: Stale total example ratio (${left}/${right}); repository ships ${live.totalExampleCount} examples (matched "${match[0]}").`,
      );
    }
  }

  const staleTotalExamplesRe = /\b(?:All\s+)?(\d+)\s+(?:shipped|repository)\s+examples\b/gi;
  while ((match = staleTotalExamplesRe.exec(content)) !== null) {
    const found = Number(match[1]);
    if (found !== live.totalExampleCount) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[stale-total-example-count] ${relPath}:${line}: Stale total example count (${found}); repository ships ${live.totalExampleCount} examples (matched "${match[0]}").`,
      );
    }
  }

  // 8. MCP control-plane tools (24) across ALL docs
  if (live.controlPlaneToolCount !== null) {
    const staleControlPlaneRe =
      /(?<![-.\w])[`*]*(\d+)[`*]*\s+`?archway_flows_\*`?\s+(?:control-plane\s+)?tools\b|(?<![-.\w])[`*]*(\d+)[`*]*\s+control-plane\s+(?:MCP\s+)?tools\b/gi;
    while ((match = staleControlPlaneRe.exec(content)) !== null) {
      const found = Number(match[1] ?? match[2]);
      if (found !== live.controlPlaneToolCount) {
        const line = findLineNumber(content, match.index);
        errors.push(
          `[stale-control-plane-tool-count] ${relPath}:${line}: Stale control-plane MCP tool count (${found}); live registry exports ${live.controlPlaneToolCount} control-plane tools (matched "${match[0]}").`,
        );
      }
    }
  }
}

function checkRelativeMarkdownLinks(relPath, content, root, errors) {
  const stripped = content.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, (m) =>
    m.replace(/[^\n]/g, ' '),
  );
  const absRoot = path.resolve(root);
  const absRepo = path.resolve(ROOT);
  const isRealRoot = absRoot === absRepo;
  const docDirInRoot = path.dirname(path.join(absRoot, relPath));
  const docDirInRepo = path.dirname(path.join(absRepo, relPath));
  const rootPrefix = `${absRoot}${path.sep}`;
  const repoPrefix = `${absRepo}${path.sep}`;
  const linkRe = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match;
  while ((match = linkRe.exec(stripped)) !== null) {
    const rawTarget = match[1];
    if (
      rawTarget.startsWith('#') ||
      /^(?:https?:|mailto:|tel:|data:)/i.test(rawTarget)
    ) {
      continue;
    }
    const targetWithoutFragment = rawTarget.split('#')[0].split('?')[0];
    if (!targetWithoutFragment) continue;
    const resolvedInRoot = path.resolve(docDirInRoot, targetWithoutFragment);
    const resolvedInRepo = path.resolve(docDirInRepo, targetWithoutFragment);
    const inRootOk =
      (resolvedInRoot === absRoot || resolvedInRoot.startsWith(rootPrefix)) &&
      existsSync(resolvedInRoot);
    const inRepoOk =
      !isRealRoot &&
      (resolvedInRepo === absRepo || resolvedInRepo.startsWith(repoPrefix)) &&
      existsSync(resolvedInRepo);
    if (!inRootOk && !inRepoOk) {
      const line = findLineNumber(content, match.index);
      errors.push(
        `[broken-doc-link] ${relPath}:${line}: Relative Markdown link "${rawTarget}" does not resolve to an existing file.`,
      );
    }
  }
}

export function checkDocDrift(root = ROOT) {
  const errors = [];
  const docs = new Map();
  const live = resolveLiveCounts(root);

  const checkGlobalRulesOnFile = (relPath, content) => {
    for (const rule of GLOBAL_FORBIDDEN_RULES) {
      const match = rule.pattern.exec(content);
      if (match) {
        const line = findLineNumber(content, match.index);
        errors.push(`[${rule.id}] ${relPath}:${line}: ${rule.message} (matched "${match[0]}")`);
      }
    }
    checkIso4217CountDrift(relPath, content, errors);
    checkRechargeWebhookDrift(relPath, content, errors);
    checkStaleConnectorCountsOnDoc(relPath, content, live, errors);
  };

  for (const relPath of CHECKED_DOC_FILES) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) {
      errors.push(`[missing-doc] ${relPath}: file does not exist.`);
      continue;
    }
    const content = readFileSync(fullPath, 'utf8');
    docs.set(relPath, content);
    checkGlobalRulesOnFile(relPath, content);
  }

  // Optional docs (guarded with existsSync so standalone CI on PR #87 / origin/main passes when absent,
  // while merged main checks them for global drift rules including Recharge V2/legacy HMAC and ISO-4217 counts)
  for (const relPath of OPTIONAL_DOC_FILES) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, 'utf8');
    docs.set(relPath, content);
    checkGlobalRulesOnFile(relPath, content);
  }

  // Tool count consistency (derived from live registry) across README, agent guide, migration guides, and estate compatibility
  const liveToolCountRe = new RegExp(
    `\\b${live.toolCount}\\s+(?:executable|built-in(?:\\s+(?:executable|commerce))?)\\s+tools\\b|\\b${live.toolCount}-tool\\b`,
    'i',
  );
  const liveShopifyCountRe = new RegExp(
    `(?:\\bShopify(?:\\s+Admin(?:\\s+\`?2026-10\`?)?)?\\s+${live.shopifyToolCount}\\b|[\`*]*\\b${live.shopifyToolCount}[\`*]*\\s+(?:live\\s+)?Shopify\\b)`,
    'i',
  );
  const liveProviderCountRe = new RegExp(
    `\\b${live.providerCount}\\s+(?:built-in\\s+)?(?:commerce\\s+)?providers\\b`,
    'i',
  );
  for (const relPath of [
    'README.md',
    'docs/AGENT-FIRST-GUIDE.md',
    'docs/MIGRATING-FROM-N8N.md',
    'docs/MIGRATING-FROM-SHOPIFY-FLOW.md',
    'docs/ESTATE-COMPATIBILITY.md',
  ]) {
    const content = docs.get(relPath);
    if (!content) continue;
    if (!liveToolCountRe.test(content)) {
      errors.push(`[tool-count-${live.toolCount}] ${relPath}: must consistently state ${live.toolCount} executable tools.`);
    }
    if (!liveShopifyCountRe.test(content)) {
      errors.push(`[shopify-count-${live.shopifyToolCount}] ${relPath}: must consistently state ${live.shopifyToolCount} Shopify tools.`);
    }
    if (!liveProviderCountRe.test(content)) {
      errors.push(`[provider-count-${live.providerCount}] ${relPath}: must consistently state ${live.providerCount} built-in providers.`);
    }
  }

  // docs/AGENT-FIRST-GUIDE.md specific invariants
  const agentGuide = docs.get('docs/AGENT-FIRST-GUIDE.md');
  if (agentGuide) {
    if (!agentGuide.includes('simulatedDecisionPathVerified') || !agentGuide.includes('liveProviderVerified')) {
      errors.push('[agent-guide-verification-contract] docs/AGENT-FIRST-GUIDE.md: must document simulatedDecisionPathVerified and liveProviderVerified.');
    }
    if (live.controlPlaneToolCount !== null) {
      const controlPlanePresenceRe = new RegExp(
        `[\`*]*\\b${live.controlPlaneToolCount}[\`*]*\\s+\`?archway_flows_\\*\`?\\s+(?:control-plane\\s+)?tools\\b`,
        'i',
      );
      if (!controlPlanePresenceRe.test(agentGuide)) {
        errors.push(`[agent-guide-control-plane-count-${live.controlPlaneToolCount}] docs/AGENT-FIRST-GUIDE.md: must document all ${live.controlPlaneToolCount} archway_flows_* control-plane tools.`);
      }
    }
    checkRelativeMarkdownLinks('docs/AGENT-FIRST-GUIDE.md', agentGuide, root, errors);
  }

  // README.md build-from-source Rust WASM prerequisite, simulated-path semantics, and token-bound webhook signing
  const readme = docs.get('README.md');
  if (readme) {
    if (!/wasm32-unknown-unknown/.test(readme) || !/\bRust\b/.test(readme)) {
      errors.push('[readme-rust-wasm-prereq] README.md: must document the Rust toolchain + wasm32-unknown-unknown prerequisite alongside pnpm build.');
    }
    if (!readme.includes('simulatedDecisionPathVerified') || !readme.includes('liveProviderVerified')) {
      errors.push('[readme-simulated-decision-path] README.md: must clarify simulatedDecisionPathVerified and liveProviderVerified: false on archway-flows test.');
    }
    if (!readme.includes('mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_')) {
      errors.push('[readme-token-bound-webhook] README.md: must document token-bound webhook signing via mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_....');
    }
    if (
      !readme.includes('X-Recharge-Webhook-Signature') ||
      !readme.includes('X-Recharge-Webhook-Timestamp') ||
      !/SHA-256\(clientSecret\s*\+\s*rawBody\)/.test(readme)
    ) {
      errors.push('[readme-recharge-v2-webhook] README.md: must document Recharge V2 verification (X-Recharge-Webhook-Signature + X-Recharge-Webhook-Timestamp via HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")) and legacy X-Recharge-Hmac-Sha256 (SHA-256(clientSecret + rawBody)).');
    }
    if (!/\b166\s+active\s+ISO-4217\b/i.test(readme)) {
      errors.push('[readme-iso4217-166] README.md: must reference the canonical 166 active ISO-4217 Table A.1 decimal codes.');
    }
    if (!/mock-backed\s+multi-process\s+verification/i.test(readme)) {
      errors.push('[readme-e2e-mock-framing] README.md: must distinguish scripts/e2e-standalone-stack.mjs and the 10-workflow Node harness as mock-backed multi-process verification rather than live external vendor store qualification.');
    }
    if (/\b31\/31\s+examples\b|\bAll\s+31\s+repository\s+examples\b/i.test(readme)) {
      errors.push('[readme-stale-example-count-31] README.md: stale example count (31); repository ships 32 examples (10 standalone + 18 estate templates + 3 extension starters + 1 root examples/commerce-order-review.flow.json).');
    }
    const workerKillMatch = /\bworker[- ]kill\b/i.exec(readme);
    if (workerKillMatch) {
      const line = findLineNumber(readme, workerKillMatch.index);
      errors.push(`[readme-stale-worker-kill] README.md:${line}: Do not describe demo:durable-recovery as a "worker kill"; describe the live Temporal test accurately as graceful worker shutdown/restart (worker1.shutdown() -> worker2) + pinned-version replay against commerce-mcp-mock (matched "${workerKillMatch[0]}").`);
    }
  }

  // docs/SHOPIFY-QUICKSTART.md specific invariants
  const quickstart = docs.get('docs/SHOPIFY-QUICKSTART.md');
  if (quickstart) {
    if (!/wasm32-unknown-unknown/.test(quickstart) || !/\bRust\b/.test(quickstart)) {
      errors.push('[quickstart-rust-wasm-prereq] docs/SHOPIFY-QUICKSTART.md: must document the Rust toolchain + wasm32-unknown-unknown prerequisite alongside pnpm build.');
    }
    if (!quickstart.includes('simulatedDecisionPathVerified') || !quickstart.includes('liveProviderVerified')) {
      errors.push('[quickstart-simulated-decision-path] docs/SHOPIFY-QUICKSTART.md: must clarify simulatedDecisionPathVerified and liveProviderVerified: false for dry-run tests.');
    }
    if (!quickstart.includes('env:ARCHWAY_FLOWS_WH_')) {
      errors.push('[quickstart-token-bound-webhook] docs/SHOPIFY-QUICKSTART.md: must document token-bound env:ARCHWAY_FLOWS_WH_* webhook secret references.');
    }
    const badTemplateMatch = /examples\/templates\/commerce-high-value-order-hold\.flow\.json/.exec(quickstart);
    if (badTemplateMatch) {
      const line = findLineNumber(quickstart, badTemplateMatch.index);
      errors.push(
        `[quickstart-estate-template] docs/SHOPIFY-QUICKSTART.md:${line}: must reference examples/standalone/shopify-webhook-high-value-hold-slack.flow.json, not examples/templates/commerce-high-value-order-hold.flow.json.`,
      );
    }
    if (!/\bwrite_publications\b/.test(quickstart)) {
      errors.push('[quickstart-write-publications] docs/SHOPIFY-QUICKSTART.md: must include write_publications in Shopify Admin scopes.');
    }
    if (/\b13\s+minimal\s+scopes\b/i.test(quickstart)) {
      errors.push('[quickstart-scope-count] docs/SHOPIFY-QUICKSTART.md: scope count must reflect all 14 minimal scopes including write_publications.');
    }
    if (!quickstart.includes('examples/standalone/shopify-webhook-vip-order-tag.flow.json')) {
      errors.push('[quickstart-vip-tutorial] docs/SHOPIFY-QUICKSTART.md: must use examples/standalone/shopify-webhook-vip-order-tag.flow.json for the 1-store First Live Workflow tutorial.');
    }
    if (!quickstart.includes('examples/standalone/shopify-webhook-high-value-hold-slack.flow.json')) {
      errors.push('[quickstart-standalone-hold] docs/SHOPIFY-QUICKSTART.md: must reference examples/standalone/shopify-webhook-high-value-hold-slack.flow.json for standalone approvals.');
    }
    if (!quickstart.includes('compose.override.yml') || !quickstart.includes('COMMERCE_MCP_CREDENTIALS_FILE') || !quickstart.includes('COMMERCE_MCP_MASTER_KEY')) {
      errors.push('[quickstart-vault-mount] docs/SHOPIFY-QUICKSTART.md: must show compose.override.yml vault mount with COMMERCE_MCP_CREDENTIALS_FILE and COMMERCE_MCP_MASTER_KEY.');
    }
    if (!quickstart.includes('node packages/cli/dist/index.js') && !quickstart.includes('pnpm run flows')) {
      errors.push('[quickstart-cli-invocation] docs/SHOPIFY-QUICKSTART.md: must include working repo-root CLI invocations ("node packages/cli/dist/index.js ..." or "pnpm run flows ...").');
    }
    if (/pnpm\s+--filter\s+@archwayai\/flows-commerce-mcp\s+run\s+seal-credentials[\s\S]{0,160}--out\s+\.\/vault\.enc\.json/.test(quickstart)) {
      errors.push('[quickstart-seal-cwd] docs/SHOPIFY-QUICKSTART.md: do not use "pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials" with relative "./vault.enc.json" (changes CWD to packages/commerce-mcp); use "node packages/commerce-mcp/dist/seal-cli.js --in ... --out ./vault.enc.json" from the repository root.');
    }
    if (!quickstart.includes('node packages/commerce-mcp/dist/seal-cli.js')) {
      errors.push('[quickstart-seal-cli-path] docs/SHOPIFY-QUICKSTART.md: must invoke "node packages/commerce-mcp/dist/seal-cli.js" from the repository root so ./vault.enc.json is written where compose.override.yml mounts it.');
    }
    if (/discover\s+all\s+(?:60|88)\s+live|all\s+(?:60|88)\s+live\s+pinned\s+tools/i.test(quickstart)) {
      errors.push('[quickstart-all-60-live-tools] docs/SHOPIFY-QUICKSTART.md: a Shopify-only live vault advertises 26 live Shopify tools, NOT all 88 tools across 25 providers (live mode only advertises configured providers).');
    }
    if (!/26\s+live\s+Shopify/i.test(quickstart) || !/only\s+advertises\s+configured\s+providers/i.test(quickstart)) {
      errors.push('[quickstart-26-live-shopify-tools] docs/SHOPIFY-QUICKSTART.md: must explicitly explain that a Shopify-only live vault advertises 26 live Shopify tools because live mode only advertises configured providers.');
    }
    if (!/same\s+Shopify\s+organization|same-organization/i.test(quickstart)) {
      errors.push('[quickstart-org-ownership] docs/SHOPIFY-QUICKSTART.md: must document the 2026 Shopify Client Credentials Grant org-ownership constraint.');
    }
    if (
      !quickstart.includes('X-Recharge-Webhook-Signature') ||
      !quickstart.includes('X-Recharge-Webhook-Timestamp') ||
      !/SHA-256\(clientSecret\s*\+\s*rawBody\)/.test(quickstart)
    ) {
      errors.push('[quickstart-recharge-v2-webhook] docs/SHOPIFY-QUICKSTART.md: must document Recharge V2 verification (X-Recharge-Webhook-Signature + X-Recharge-Webhook-Timestamp via HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")) and legacy X-Recharge-Hmac-Sha256 (SHA-256(clientSecret + rawBody)).');
    }
    if (
      !quickstart.includes('examples/standalone/shopify-loop-return-triage.flow.json') ||
      !quickstart.includes('examples/standalone/shopify-recharge-failed-charge-recovery.flow.json') ||
      !/event\+payload\s+digest/i.test(quickstart)
    ) {
      errors.push('[quickstart-loop-recharge-native-triggers] docs/SHOPIFY-QUICKSTART.md: must document native provider webhook triggers on examples/standalone/shopify-loop-return-triage.flow.json and examples/standalone/shopify-recharge-failed-charge-recovery.flow.json plus event+payload digest fallback when delivery headers are missing.');
    }
    if (!/\b166\s+active\s+ISO-4217\b/i.test(quickstart)) {
      errors.push('[quickstart-iso4217-166] docs/SHOPIFY-QUICKSTART.md: must reference the canonical 166 active ISO-4217 Table A.1 decimal codes.');
    }
    if (!/mock-backed\s+multi-process\s+verification/i.test(quickstart)) {
      errors.push('[quickstart-e2e-mock-framing] docs/SHOPIFY-QUICKSTART.md: must distinguish scripts/e2e-standalone-stack.mjs and the 10-workflow Node harness as mock-backed multi-process verification rather than live external vendor store qualification.');
    }
    if (/\b31\/31\s+examples\b|\bAll\s+31\s+repository\s+examples\b/i.test(quickstart)) {
      errors.push('[quickstart-stale-example-count-31] docs/SHOPIFY-QUICKSTART.md: stale example count (31); repository ships 32 examples (10 standalone + 18 estate templates + 3 extension starters + 1 root examples/commerce-order-review.flow.json).');
    }
  }

  // docs/MIGRATING-FROM-SHOPIFY-FLOW.md specific invariants
  const shopifyMigration = docs.get('docs/MIGRATING-FROM-SHOPIFY-FLOW.md');
  if (shopifyMigration) {
    if (!/\bwrite_publications\b/.test(shopifyMigration)) {
      errors.push('[shopify-migration-write-publications] docs/MIGRATING-FROM-SHOPIFY-FLOW.md: must include write_publications.');
    }
    if (!/\b27\s+exact\b/i.test(shopifyMigration) || !/\b6\s+derived\b/i.test(shopifyMigration)) {
      errors.push('[shopify-migration-trigger-counts] docs/MIGRATING-FROM-SHOPIFY-FLOW.md: must document the 27 exact vs 6 derived trigger mappings.');
    }
    for (const derivedTrigger of [
      'order_risk_analyzed',
      'order_ready_to_fulfill',
      'order_transaction_created',
      'product_status_updated',
      'fulfillment_event_created',
      'inventory_item_created',
    ]) {
      if (!shopifyMigration.includes(derivedTrigger)) {
        errors.push(`[shopify-migration-derived-trigger] docs/MIGRATING-FROM-SHOPIFY-FLOW.md: missing derived trigger "${derivedTrigger}".`);
      }
    }
  }

  // docs/MIGRATING-FROM-N8N.md specific invariants
  const n8nMigration = docs.get('docs/MIGRATING-FROM-N8N.md');
  if (n8nMigration) {
    for (const stage of [
      'Parsed',
      'Structurally translated',
      'Executable with bundled connectors',
      'Workflow-tested',
      'Live provider-verified',
    ]) {
      if (!new RegExp(stage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(n8nMigration)) {
        errors.push(`[n8n-migration-honesty-stage] docs/MIGRATING-FROM-N8N.md: missing 5-stage honesty model stage "${stage}".`);
      }
    }
    for (const code of [
      'N8N_UNKNOWN_OUTPUT_FIELD',
      'N8N_PARAMETER_DROPPED',
      'N8N_COLLECTION_CARDINALITY_MISMATCH',
    ]) {
      if (!n8nMigration.includes(code)) {
        errors.push(`[n8n-migration-hazard-code] docs/MIGRATING-FROM-N8N.md: must document hazard code "${code}".`);
      }
    }
  }

  // docs/ESTATE-COMPATIBILITY.md specific invariants
  const estateCompat = docs.get('docs/ESTATE-COMPATIBILITY.md');
  if (estateCompat) {
    if (!/built-in\s+HMAC/i.test(estateCompat) || !/ARCHWAY_FLOWS_STANDALONE_APPROVALS/.test(estateCompat)) {
      errors.push('[estate-standalone-approvals] docs/ESTATE-COMPATIBILITY.md: must document built-in HMAC-signed standalone approvals (ARCHWAY_FLOWS_STANDALONE_APPROVALS).');
    }
    if (!/Action\s+Ledger[\s\S]{0,60}\boptional\b/i.test(estateCompat)) {
      errors.push('[estate-ledger-optional] docs/ESTATE-COMPATIBILITY.md: must state that external Action Ledger is optional for standalone deployments.');
    }

    const standaloneRecipeCountRe = new RegExp(
      `\\b${live.standaloneExampleCount}\\s+(?:ready-to-run\\s+)?(?:standalone\\s+)?(?:(?:commerce|Shopify)\\s+)?(?:webhook\\s+)?(?:recipes|examples|workflows)\\b`,
      'i',
    );
    if (!standaloneRecipeCountRe.test(estateCompat)) {
      errors.push(
        `[estate-standalone-recipe-count] docs/ESTATE-COMPATIBILITY.md: must state the live standalone example count (${live.standaloneExampleCount} recipes/examples in examples/standalone/).`,
      );
    }

    const estateTemplateCountRe = new RegExp(
      `\\b${live.estateTemplateCount}\\s+(?:paired\\s+)?(?:estate\\s+)?(?:starter\\s+)?templates\\b`,
      'i',
    );
    if (!estateTemplateCountRe.test(estateCompat)) {
      errors.push(
        `[estate-template-count] docs/ESTATE-COMPATIBILITY.md: must state the live paired estate template count (${live.estateTemplateCount} templates in examples/templates/).`,
      );
    }

    checkRelativeMarkdownLinks('docs/ESTATE-COMPATIBILITY.md', estateCompat, root, errors);
  }

  // Optional examples/standalone/README.md invariants (guarded when present)
  const standaloneReadmeRel = 'examples/standalone/README.md';
  const standaloneReadme = docs.get(standaloneReadmeRel);
  if (standaloneReadme !== undefined) {
    const isRealRoot = path.resolve(root) === path.resolve(ROOT);
    if (isRealRoot || /\bcommerce-mcp\b/i.test(standaloneReadme)) {
      if (!liveToolCountRe.test(standaloneReadme)) {
        errors.push(
          `[standalone-readme-tool-count-${live.toolCount}] ${standaloneReadmeRel}: must consistently state ${live.toolCount} executable tools.`,
        );
      }
      if (!liveProviderCountRe.test(standaloneReadme)) {
        errors.push(
          `[standalone-readme-provider-count-${live.providerCount}] ${standaloneReadmeRel}: must consistently state ${live.providerCount} built-in providers.`,
        );
      }
      if (!liveShopifyCountRe.test(standaloneReadme)) {
        errors.push(
          `[standalone-readme-shopify-count-${live.shopifyToolCount}] ${standaloneReadmeRel}: must consistently state ${live.shopifyToolCount} Shopify tools.`,
        );
      }
      const standaloneReadmeRecipeRe = new RegExp(
        `\\b${live.standaloneExampleCount}\\s+(?:ready-to-run\\s+)?(?:standalone\\s+)?(?:(?:self-hosted|commerce|Shopify)\\s+)*(?:webhook\\s+)?(?:recipes|examples|workflows)\\b`,
        'i',
      );
      if (!standaloneReadmeRecipeRe.test(standaloneReadme)) {
        errors.push(
          `[standalone-readme-recipe-count] ${standaloneReadmeRel}: must state the live standalone workflow count (${live.standaloneExampleCount} workflows/recipes in examples/standalone/).`,
        );
      }
      checkRelativeMarkdownLinks(standaloneReadmeRel, standaloneReadme, root, errors);
    }
  }

  // Optional packages/commerce-mcp/README.md Klaviyo revision drift guard
  // (guarded with existsSync so standalone CI on origin/main still passes when commerce-mcp is absent)
  const commerceMcpReadmeRel = 'packages/commerce-mcp/README.md';
  const commerceMcpReadme = docs.get(commerceMcpReadmeRel);
  if (commerceMcpReadme !== undefined) {
    const staleKlaviyoMatch = /\b2024-10-15\b/.exec(commerceMcpReadme);
    if (staleKlaviyoMatch) {
      const line = findLineNumber(commerceMcpReadme, staleKlaviyoMatch.index);
      errors.push(
        `[commerce-mcp-stale-klaviyo-revision] ${commerceMcpReadmeRel}:${line}: Stale Klaviyo revision "2024-10-15"; must document Klaviyo revision "2026-07-15".`,
      );
    }
    if (!/\b2026-07-15\b/.test(commerceMcpReadme)) {
      errors.push(
        `[commerce-mcp-klaviyo-revision-2026-07-15] ${commerceMcpReadmeRel}: must document Klaviyo revision "2026-07-15".`,
      );
    }
  }

  // Executable CLI and root script checks (work both standalone on origin/main and merged with PR #91)
  // Optional docs/PRODUCTION-READINESS.md invariants (guarded when present)
  const prodReadiness = docs.get('docs/PRODUCTION-READINESS.md');
  if (prodReadiness !== undefined) {
    if (!/Developer\s+preview/i.test(prodReadiness)) {
      errors.push('[prod-readiness-developer-preview] docs/PRODUCTION-READINESS.md: must retain honest Developer preview framing.');
    }
    const prodWorkerKillMatch = /\bworker[- ]kill\b/i.exec(prodReadiness);
    if (prodWorkerKillMatch) {
      const line = findLineNumber(prodReadiness, prodWorkerKillMatch.index);
      errors.push(`[prod-readiness-stale-worker-kill] docs/PRODUCTION-READINESS.md:${line}: Do not describe demo:durable-recovery as a "worker kill"; describe graceful worker shutdown/restart and note unplanned SIGKILL recovery requires an independent process-termination test (matched "${prodWorkerKillMatch[0]}").`);
    }
    const staleCorpusMultiProc = /(?:\b12\/12\b|12\s+public\s+migration\s+corpus\s+fixtures[^.\n]{0,140}(?:Workflow-tested|multi-process))/i.exec(prodReadiness);
    if (staleCorpusMultiProc) {
      const line = findLineNumber(prodReadiness, staleCorpusMultiProc.index);
      errors.push(`[prod-readiness-stale-corpus-multiprocess] docs/PRODUCTION-READINESS.md:${line}: Do not classify all 12 migration corpus fixtures as multi-process workflow-tested or "12/12"; state 9 strict simulated dry-runs + 3 expected activation blockers (matched "${staleCorpusMultiProc[0]}").`);
    }
    for (const [id, needle] of [
      ['prod-readiness-backup-drill', 'deploy/single-host/backup.test.sh'],
      ['prod-readiness-soak', 'scripts/soak-phase2.mjs'],
      ['prod-readiness-replay', 'replay_origin_main_compat'],
      ['prod-readiness-qualify-shopify', 'scripts/qualify-live-shopify.mjs'],
    ]) {
      if (!prodReadiness.includes(needle)) {
        errors.push(`[${id}] docs/PRODUCTION-READINESS.md: must document "${needle}".`);
      }
    }
  }

  // README links to migration corpus, durable recovery demo, qualification harness, scaffold SDK, and production readiness doc
  if (readme && existsSync(path.join(root, 'examples/migration-corpus/manifest.json'))) {
    for (const needle of [
      'demo:durable-recovery',
      'examples/migration-corpus/',
      'scripts/qualify-live-shopify.mjs',
      'scripts/scaffold-connector.mjs',
      'docs/PRODUCTION-READINESS.md',
    ]) {
      if (!readme.includes(needle)) {
        errors.push(`[readme-oss-corpus-sdk-links] README.md: must reference "${needle}".`);
      }
    }
  }

  // Executable CLI and root script checks (work both standalone on origin/main and merged with PR #91)
  const rootPkgPath = path.join(root, 'package.json');
  if (existsSync(rootPkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
      if (pkg?.scripts?.flows !== 'node packages/cli/dist/index.js') {
        errors.push('[root-flows-script] package.json: must define scripts.flows = "node packages/cli/dist/index.js".');
      }
      if (
        existsSync(path.join(root, 'scripts/demo-durable-recovery.mjs')) &&
        pkg?.scripts?.['demo:durable-recovery'] !== 'node scripts/demo-durable-recovery.mjs'
      ) {
        errors.push('[root-demo-durable-recovery-script] package.json: must define scripts["demo:durable-recovery"] = "node scripts/demo-durable-recovery.mjs".');
      }
    } catch (err) {
      errors.push(`[root-flows-script] package.json: failed to parse (${err instanceof Error ? err.message : String(err)}).`);
    }
  }

  const cliDistPath = path.join(root, 'packages/cli/dist/index.js');
  if (existsSync(cliDistPath)) {
    try {
      const out = execFileSync(process.execPath, [cliDistPath, '--version'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (!/^\d+\.\d+\.\d+/.test(out)) {
        errors.push(`[cli-exec-version] node packages/cli/dist/index.js --version returned unexpected output "${out}".`);
      }
    } catch (err) {
      errors.push(`[cli-exec-version] node packages/cli/dist/index.js --version failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const sealDistPath = path.join(root, 'packages/commerce-mcp/dist/seal-cli.js');
  if (existsSync(sealDistPath)) {
    try {
      execFileSync(process.execPath, [sealDistPath, '--help'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      errors.push(`[seal-cli-exec-help] node packages/commerce-mcp/dist/seal-cli.js --help failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let root = ROOT;
  const rootFlagIdx = process.argv.indexOf('--root');
  if (rootFlagIdx !== -1) {
    const candidate = process.argv[rootFlagIdx + 1];
    if (!candidate) {
      console.error('Usage: node scripts/check-doc-drift.mjs [--root <dir>]');
      process.exit(2);
    }
    root = path.resolve(candidate);
  }

  const errors = checkDocDrift(root);
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exit(1);
  }
  console.log(`Doc drift check OK: ${CHECKED_DOC_FILES.length} docs verified (0 drift findings).`);
}
