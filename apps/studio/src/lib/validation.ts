import {
  parseKernelExpr,
  validateFlowDefinition,
  validateKernelFilter,
  type FlowValidationFinding,
  type ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import { computeToolDigest, exportTop25ConnectTools, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import type { StudioFlow, ValidationSummary } from './types';
ensureBrowserBuffer();

const DEFAULT_STUDIO_TOOL_SCHEMAS: ReadonlyMap<string, ToolSchemaPinDescriptor> = new Map(
  exportTop25ConnectTools().map(tool => [
    tool.name,
    {
      name: tool.name,
      schemaHash: tool.schemaHash,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      readOnly:
        tool.annotations.readOnlyHint === true &&
        tool.annotations.destructiveHint !== true &&
        tool.sideEffects === 'none',
    },
  ]),
);

export function buildStudioToolSchemas(
  connectTools?: readonly PinnedConnectToolDescriptor[],
): ReadonlyMap<string, ToolSchemaPinDescriptor> {
  if (!connectTools || connectTools.length === 0) return DEFAULT_STUDIO_TOOL_SCHEMAS;
  const schemas = new Map<string, ToolSchemaPinDescriptor>(DEFAULT_STUDIO_TOOL_SCHEMAS);
  for (const tool of connectTools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) continue;
    try {
      const inputSchema =
        tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
          ? (tool.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {}, additionalProperties: false };
      const outputSchema =
        tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)
          ? (tool.outputSchema as Record<string, unknown>)
          : undefined;
      schemas.set(tool.name, {
        name: tool.name,
        schemaHash: computeToolDigest(tool),
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        readOnly:
          tool.annotations?.readOnlyHint === true &&
          tool.annotations?.destructiveHint !== true,
      });
    } catch {
      // Skip malformed descriptors from live discovery
    }
  }
  return schemas;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectKernelParityFindings(flow: StudioFlow): FlowValidationFinding[] {
  const extra: FlowValidationFinding[] = [];
  const checkExprs = (value: unknown, path: string, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 24) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => checkExprs(item, `${path}.${index}`, depth + 1));
      return;
    }
    const obj = value as Record<string, unknown>;
    if (Object.hasOwn(obj, '$expr')) {
      if (Object.keys(obj).length !== 1 || typeof obj.$expr !== 'string') {
        extra.push({
          rule: 'R03_EXPR_SYNTAX_AND_REFS',
          severity: 'error',
          path,
          message: 'Expression object must contain only a string $expr field',
        });
        return;
      }
      try {
        parseKernelExpr(obj.$expr);
      } catch (error) {
        extra.push({
          rule: 'R03_EXPR_SYNTAX_AND_REFS',
          severity: 'error',
          path,
          message: error instanceof Error ? error.message : 'Invalid kernel expression',
        });
      }
      return;
    }
    for (const [key, child] of Object.entries(obj)) {
      checkExprs(child, `${path}.${key}`, depth + 1);
    }
  };

  if (flow.trigger.filter !== undefined) {
    const res = validateKernelFilter(flow.trigger.filter);
    if (!res.ok) {
      extra.push({ rule: 'R04_FILTER_AST', severity: 'error', path: '$.trigger.filter', message: res.error });
    }
  }
  checkExprs(flow.trigger, '$.trigger');

  const checkConditionValue = (val: unknown, path: string) => {
    if (isRecord(val) && Object.hasOwn(val, '$expr')) return;
    const res = validateKernelFilter(val);
    if (!res.ok) {
      extra.push({ rule: 'R04_FILTER_AST', severity: 'error', path, message: res.error });
    }
  };

  const inspectNodes = (nodes: readonly unknown[], basePath: string, depth: number) => {
    if (depth > 8) return;
    for (const [index, rawNode] of nodes.entries()) {
      if (!isRecord(rawNode)) continue;
      const base = `${basePath}.${index}`;
      checkExprs(rawNode, base);
      if (rawNode.type === 'branch') {
        if (rawNode.condition === undefined) {
          extra.push({ rule: 'R04_FILTER_AST', severity: 'error', path: `${base}.condition`, message: 'Branch node requires a condition' });
        } else {
          checkConditionValue(rawNode.condition, `${base}.condition`);
        }
      } else if (rawNode.condition !== undefined) {
        checkConditionValue(rawNode.condition, `${base}.condition`);
      }
      if (rawNode.filter !== undefined) {
        const res = validateKernelFilter(rawNode.filter);
        if (!res.ok) {
          extra.push({ rule: 'R04_FILTER_AST', severity: 'error', path: `${base}.filter`, message: res.error });
        }
      }
      if (rawNode.type === 'switch') {
        if (!Array.isArray(rawNode.cases)) {
          extra.push({
            rule: 'R01_GRAPH_IDS_AND_PORTS',
            severity: 'error',
            path: `${base}.cases`,
            message: 'Switch node requires an array of cases',
          });
        } else {
          const seenPorts = new Set<string>();
          rawNode.cases.forEach((entry, caseIdx) => {
            if (!isRecord(entry)) {
              extra.push({
                rule: 'R01_GRAPH_IDS_AND_PORTS',
                severity: 'error',
                path: `${base}.cases.${caseIdx}`,
                message: 'Switch case must be an object with port and condition',
              });
              return;
            }
            if (entry.port !== undefined && entry.name !== undefined) {
              extra.push({
                rule: 'R01_GRAPH_IDS_AND_PORTS',
                severity: 'error',
                path: `${base}.cases.${caseIdx}`,
                message: 'Switch case cannot specify both port and name',
              });
            }
            const portRaw = entry.port !== undefined ? entry.port : entry.name;
            if (typeof portRaw !== 'string' || !portRaw.trim() || portRaw === 'default' || portRaw === 'error') {
              extra.push({
                rule: 'R01_GRAPH_IDS_AND_PORTS',
                severity: 'error',
                path: `${base}.cases.${caseIdx}.port`,
                message: 'Switch case requires a non-empty non-reserved port name',
              });
            } else if (seenPorts.has(portRaw)) {
              extra.push({
                rule: 'R01_GRAPH_IDS_AND_PORTS',
                severity: 'error',
                path: `${base}.cases.${caseIdx}.port`,
                message: `Duplicate switch case port "${portRaw}"`,
              });
            } else {
              seenPorts.add(portRaw);
            }
            const hasCondition = entry.condition !== undefined;
            const hasWhen = entry.when !== undefined;
            if (hasCondition && hasWhen) {
              extra.push({
                rule: 'R04_FILTER_AST',
                severity: 'error',
                path: `${base}.cases.${caseIdx}`,
                message: 'Switch case cannot specify both condition and when',
              });
              return;
            }
            if (!hasCondition && !hasWhen) {
              extra.push({
                rule: 'R04_FILTER_AST',
                severity: 'error',
                path: `${base}.cases.${caseIdx}.condition`,
                message: 'Switch case requires a condition',
              });
              return;
            }
            if (hasCondition) {
              checkConditionValue(entry.condition, `${base}.cases.${caseIdx}.condition`);
            }
            if (hasWhen) {
              checkConditionValue(entry.when, `${base}.cases.${caseIdx}.when`);
            }
          });
        }
      }
      if (rawNode.type === 'for_each' && rawNode.body !== undefined) {
        if (Array.isArray(rawNode.body)) {
          inspectNodes(rawNode.body, `${base}.body`, depth + 1);
        } else if (isRecord(rawNode.body) && Array.isArray(rawNode.body.nodes)) {
          inspectNodes(rawNode.body.nodes, `${base}.body.nodes`, depth + 1);
        }
      }
      if (rawNode.type === 'subflow' && isRecord(rawNode.definition)) {
        if (isRecord(rawNode.definition.trigger) && rawNode.definition.trigger.filter !== undefined) {
          const res = validateKernelFilter(rawNode.definition.trigger.filter);
          if (!res.ok) {
            extra.push({ rule: 'R04_FILTER_AST', severity: 'error', path: `${base}.definition.trigger.filter`, message: res.error });
          }
        }
        if (Array.isArray(rawNode.definition.nodes)) {
          inspectNodes(rawNode.definition.nodes, `${base}.definition.nodes`, depth + 1);
        }
      }
    }
  };

  inspectNodes(flow.nodes, '$.nodes', 0);
  return extra;
}

export function validateStudioFlow(
  flow: StudioFlow,
  connectTools?: readonly PinnedConnectToolDescriptor[],
): ValidationSummary {
  const result = validateFlowDefinition(flow, {
    strict: true,
    toolSchemas: buildStudioToolSchemas(connectTools),
  });
  const seen = new Set(result.findings.map(f => `${f.rule}:${f.path}:${f.message}`));
  const merged: FlowValidationFinding[] = [...result.findings];
  for (const finding of collectKernelParityFindings(flow)) {
    const key = `${finding.rule}:${finding.path}:${finding.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(finding);
    }
  }
  const findingsByNode = new Map<string, FlowValidationFinding[]>();
  const globalFindings: FlowValidationFinding[] = [];
  for (const finding of merged) {
    let nodeId: string | undefined;
    if (/^\$\.trigger(?:\.|$)/.test(finding.path)) nodeId = flow.trigger.id;
    const nodeMatch = /^\$\.nodes\.(\d+)(?:\.|$)/.exec(finding.path);
    if (nodeMatch) nodeId = flow.nodes[Number(nodeMatch[1])]?.id;
    const edgeMatch = /^\$\.edges\.(\d+)(?:\.|$)/.exec(finding.path);
    if (edgeMatch) {
      const edge = flow.edges[Number(edgeMatch[1])];
      nodeId = edge && [flow.trigger, ...flow.nodes].some(node => node.id === edge.from) ? edge.from : undefined;
    }
    if (!nodeId && (finding.rule === 'R02_ACYCLIC_AND_REACHABLE' || finding.rule === 'R11_WAIT_STALE_TRIGGER')) {
      const match = /\bNode ([a-z_][a-z0-9_]*)\b/.exec(finding.message);
      nodeId = match?.[1];
    }
    if (nodeId) findingsByNode.set(nodeId, [...(findingsByNode.get(nodeId) ?? []), finding]);
    else globalFindings.push(finding);
  }
  const errorCount = merged.filter(f => f.severity === 'error').length;
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount: merged.filter(f => f.severity === 'warning').length,
    findings: merged,
    findingsByNode,
    globalFindings,
  };
}
