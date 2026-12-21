import { canonicalizeJson, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import { z } from 'zod';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from './json-schema.js';
import { computeToolDigest, type PinnedConnectToolDescriptor, type ToolAnnotations } from './mcp-bridge.js';

export const FLOW_EXTENSION_SCHEMA = 'archway.flow-extension.v1';
const id = z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/);
const name = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const title = z.string().min(1).max(160);
const description = z.string().min(1).max(1000);
const jsonSchema = z.custom<JsonSchema>(validateJsonSchema, 'Invalid JSON Schema');
const triggerSchema = z.object({ id, eventName: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/), title, description, propertiesSchema: jsonSchema, samplePayload: z.unknown(), refreshQueryId: id.optional() }).strict();
const querySchema = z.object({ id, title, description, toolOrOperation: name, inputSchema: jsonSchema, outputSchema: jsonSchema, sideEffects: z.literal('none'), connectToolName: name.optional() }).strict();
const actionSchema = z.object({ id, title, description: description.optional(), toolOrOperation: name, inputSchema: jsonSchema, outputSchema: jsonSchema, sideEffects: z.enum(['none', 'idempotent', 'non_idempotent']), defaultRisk: z.enum(['low', 'standard', 'high']), connectToolName: name.optional() }).strict();
const pickerPath = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/).refine(v => !v.split('.').some(s => ['__proto__', 'constructor', 'prototype'].includes(s)));
const pickerSchema = z.object({ id, title, queryId: id, labelPath: pickerPath, valuePath: pickerPath }).strict();
export const extensionManifestSchema = z.object({ schema: z.literal(FLOW_EXTENSION_SCHEMA), appSlug: z.string().regex(/^[a-z][a-z0-9_-]{1,62}$/), version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/), title, description, triggers: z.array(triggerSchema), queries: z.array(querySchema), actions: z.array(actionSchema), pickers: z.array(pickerSchema) }).strict();
export type ExtensionManifest = z.infer<typeof extensionManifestSchema>;
export type ExtensionTrigger = z.infer<typeof triggerSchema>;
export type ExtensionQuery = z.infer<typeof querySchema>;
export type ExtensionAction = z.infer<typeof actionSchema>;
export type ExtensionPicker = z.infer<typeof pickerSchema>;
export interface ExtensionFinding { path: string; message: string }
export type ExtensionValidationResult = { ok: true; manifest: ExtensionManifest; manifest_sha256: string; findings: [] } | { ok: false; findings: ExtensionFinding[] };
export function validateExtensionManifest(raw: unknown): ExtensionValidationResult {
  let canonical: string;
  try { canonical = canonicalizeJson(raw); } catch (e) { return { ok: false, findings: [{ path: '$', message: e instanceof Error ? e.message : 'Invalid JSON' }] }; }
  const secrets = scanRawSecrets(raw); if (secrets.length) return { ok: false, findings: secrets };
  const parsed = extensionManifestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, findings: parsed.error.issues.map(i => ({ path: `$.${i.path.join('.')}`, message: i.message })) };
  const manifest = parsed.data; const findings: ExtensionFinding[] = [];
  const unique = (items: readonly string[], path: string): void => { if (new Set(items).size !== items.length) findings.push({ path, message: 'Duplicate identifier' }); };
  for (const key of ['triggers', 'queries', 'actions', 'pickers'] as const) unique(manifest[key].map(x => x.id), `$.${key}`);
  unique([...manifest.triggers, ...manifest.queries, ...manifest.actions, ...manifest.pickers].map(x => x.id), '$.ids');
  unique(manifest.triggers.map(x => x.eventName), '$.triggers.eventName');
  unique([...manifest.queries, ...manifest.actions].map(x => x.connectToolName ?? x.toolOrOperation), '$.connectToolName');
  for (const trigger of manifest.triggers) {
    if (trigger.propertiesSchema.type !== 'object' || !isObject(trigger.samplePayload) || !matchesJsonSchema(trigger.samplePayload, trigger.propertiesSchema)) findings.push({ path: '$.triggers', message: 'Invalid trigger schema or sample payload' });
  }
  for (const tool of [...manifest.queries, ...manifest.actions]) if (tool.inputSchema.type !== 'object') findings.push({ path: '$.inputSchema', message: 'Input schema must have object type' });
  const queries = new Set(manifest.queries.map(q => q.id));
  for (const trigger of manifest.triggers) if (trigger.refreshQueryId && !queries.has(trigger.refreshQueryId)) findings.push({ path: '$.triggers.refreshQueryId', message: 'Unknown query' });
  for (const picker of manifest.pickers) if (!queries.has(picker.queryId)) findings.push({ path: '$.pickers.queryId', message: 'Unknown query' });
  return findings.length ? { ok: false, findings } : { ok: true, manifest, manifest_sha256: sha256Hex(canonical), findings: [] };
}
export const validateFlowExtensionManifest = validateExtensionManifest;
export interface ConnectToolDescriptor extends PinnedConnectToolDescriptor { name: string; description: string; inputSchema: JsonSchema; outputSchema: JsonSchema; annotations: ToolAnnotations; schemaHash: string; appSlug: string; kind: 'query' | 'action'; extensionId: string; sideEffects: 'none' | 'idempotent' | 'non_idempotent'; defaultRisk: 'low' | 'standard' | 'high' }
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
export class ExtensionRegistry {
  private readonly manifests = new Map<string, { manifest: ExtensionManifest; manifest_sha256: string }>();
  private readonly triggers = new Map<string, ExtensionTrigger>();
  private readonly queries = new Map<string, ExtensionQuery>();
  private readonly actions = new Map<string, ExtensionAction>();
  private readonly pickers = new Map<string, ExtensionPicker>();
  register(rawManifest: unknown): ExtensionValidationResult { return this.store(rawManifest, false); }
  private store(rawManifest: unknown, replacing: boolean): ExtensionValidationResult {
    const result = validateExtensionManifest(rawManifest); if (!result.ok) return result;
    const candidate = result.manifest;
    const existing = [...this.manifests.values()].map(x => x.manifest).filter(x => !replacing || x.appSlug !== candidate.appSlug);
    const checks: [string, string[], string[]][] = [
      ['appSlug', [candidate.appSlug], existing.map(x => x.appSlug)],
      ['id', [...candidate.triggers, ...candidate.queries, ...candidate.actions, ...candidate.pickers].map(x => x.id), existing.flatMap(x => [...x.triggers, ...x.queries, ...x.actions, ...x.pickers].map(y => y.id))],
      ['trigger id', candidate.triggers.map(x => x.id), existing.flatMap(x => x.triggers.map(y => y.id))],
      ['trigger eventName', candidate.triggers.map(x => x.eventName), existing.flatMap(x => x.triggers.map(y => y.eventName))],
      ['query id', candidate.queries.map(x => x.id), existing.flatMap(x => x.queries.map(y => y.id))],
      ['action id', candidate.actions.map(x => x.id), existing.flatMap(x => x.actions.map(y => y.id))],
      ['picker id', candidate.pickers.map(x => x.id), existing.flatMap(x => x.pickers.map(y => y.id))],
      ['Connect tool name', [...candidate.queries, ...candidate.actions].map(x => x.connectToolName ?? x.toolOrOperation), existing.flatMap(x => [...x.queries, ...x.actions].map(y => y.connectToolName ?? y.toolOrOperation))],
    ];
    const findings = checks.flatMap(([path, a, b]) => a.filter(x => b.includes(x)).map(symbol => ({ path, message: `Registry collision: ${symbol}` })));
    if (findings.length) return { ok: false, findings };
    const clone = structuredClone(result.manifest);
    this.manifests.set(clone.appSlug, { manifest: clone, manifest_sha256: result.manifest_sha256 });
    this.rebuildIndexes();
    return result;
  }
  replace(rawManifest: unknown): { previousSha256: string; nextSha256: string } {
    const parsed = validateExtensionManifest(rawManifest);
    if (!parsed.ok) throw new Error(`Invalid manifest: ${JSON.stringify(parsed.findings)}`);
    const previous = this.manifests.get(parsed.manifest.appSlug);
    if (!previous) throw new Error(`Unknown manifest: ${parsed.manifest.appSlug}`);
    const result = this.store(rawManifest, true);
    if (!result.ok) throw new Error(`Invalid manifest: ${JSON.stringify(result.findings)}`);
    return { previousSha256: previous.manifest_sha256, nextSha256: result.manifest_sha256 };
  }
  private rebuildIndexes(): void {
    this.triggers.clear(); this.queries.clear(); this.actions.clear(); this.pickers.clear();
    for (const { manifest } of this.manifests.values()) {
      for (const entry of manifest.triggers) this.triggers.set(entry.eventName, entry);
      for (const entry of manifest.queries) this.queries.set(entry.id, entry);
      for (const entry of manifest.actions) this.actions.set(entry.id, entry);
      for (const entry of manifest.pickers) this.pickers.set(entry.id, entry);
    }
  }
  listManifests(): ExtensionManifest[] { return [...this.manifests.values()].map(x => structuredClone(x.manifest)); }
  getManifest(appSlug: string): ExtensionManifest | undefined { const x = this.manifests.get(appSlug); return x && structuredClone(x.manifest); }
  getTriggerByEventName(eventName: string): ExtensionTrigger | undefined { const x = this.triggers.get(eventName); return x && structuredClone(x); }
  getQuery(id: string): ExtensionQuery | undefined { const x = this.queries.get(id); return x && structuredClone(x); }
  getAction(id: string): ExtensionAction | undefined { const x = this.actions.get(id); return x && structuredClone(x); }
  getPicker(id: string): ExtensionPicker | undefined { const x = this.pickers.get(id); return x && structuredClone(x); }
  exportConnectToolDescriptors(): Record<string, ConnectToolDescriptor> {
    const entries: [string, ConnectToolDescriptor][] = [];
    for (const { manifest } of this.manifests.values()) for (const [kind, tools] of [['query', manifest.queries], ['action', manifest.actions]] as const) for (const tool of tools) {
      const effects = tool.sideEffects; const readOnly = effects === 'none';
      const annotations = { readOnlyHint: readOnly, destructiveHint: effects === 'non_idempotent', idempotentHint: effects !== 'non_idempotent', openWorldHint: true };
      const pinned = { name: tool.connectToolName ?? tool.toolOrOperation, description: tool.description ?? tool.title, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, annotations };
      const risk = 'defaultRisk' in tool ? tool.defaultRisk : 'low';
      entries.push([pinned.name, { ...pinned, schemaHash: computeToolDigest(pinned), appSlug: manifest.appSlug, kind, extensionId: tool.id, sideEffects: effects, defaultRisk: risk }]);
    }
    return Object.fromEntries(entries.sort(([a], [b]) => compare(a, b)));
  }
  exportKernelToolSchemas(): Record<string, PinnedConnectToolDescriptor> {
    return Object.fromEntries(Object.entries(this.exportConnectToolDescriptors()).map(([key, v]) => [key, { name: v.name, description: v.description, inputSchema: v.inputSchema, outputSchema: v.outputSchema, annotations: v.annotations }]));
  }
  exportPaletteMetadata(): { triggers: object[]; queries: object[]; actions: object[]; pickers: object[] } {
    const result: { triggers: object[]; queries: object[]; actions: object[]; pickers: object[] } = { triggers: [], queries: [], actions: [], pickers: [] };
    const descriptors = this.exportConnectToolDescriptors();
    for (const { manifest, manifest_sha256 } of this.manifests.values()) for (const kind of ['triggers', 'queries', 'actions', 'pickers'] as const) for (const entry of manifest[kind]) {
      const schemaHash = 'toolOrOperation' in entry ? descriptors[entry.connectToolName ?? entry.toolOrOperation]?.schemaHash : undefined;
      result[kind].push({ ...structuredClone(entry), appSlug: manifest.appSlug, manifest_sha256, ...(schemaHash ? { schemaHash } : {}) });
    }
    return result;
  }
}
