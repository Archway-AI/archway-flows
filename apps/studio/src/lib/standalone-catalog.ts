import { canonicalizeJson, scanRawSecrets, sha256Hex, simulateFlowDryRun, simulateSingleStep, validateFlowDefinition } from '@archwayai/flows-config';
import * as flowsExtensions from '@archwayai/flows-extensions';
import {
  TOP25_STARTER_TEMPLATES,
  analyzeSimulationInconclusiveProvenance,
  computeSimulationVerificationSummary,
  generateSchemaLockedFlowDraft,
  listFlowTemplates,
  type ExtensionManifest,
  type FlowTemplateDescriptor,
} from '@archwayai/flows-extensions';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import { DEFAULT_STUDIO_MANIFESTS, inspectFlowUnavailableOptionalSteps } from './capabilities';
import { layoutTemplateCopy, stampNewFlowDirection } from './graph';
import { findManualReviewItems, findMigrationPlaceholderNodes } from './migration-placeholders';
import {
  normalizeSimulationPayload,
  normalizeSimulationStepPayload,
  resolveAuthoritativeExecutionKind,
} from './test-results';
import type { StudioCopilotDraftRequest, StudioCopilotDraftResponse, StudioDataSource, StudioFlow, StudioFlowVersion, StudioRun, StudioRunStep } from './types';
import { buildStudioToolSchemas } from './validation';

ensureBrowserBuffer();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasFlowNodeId(nodes: readonly unknown[], targetId: string, depth = 0): boolean {
  if (depth > 16) return false;
  for (const item of nodes) {
    if (!isRecord(item)) continue;
    if (item.id === targetId) return true;
    const body = item.body;
    if (Array.isArray(body) && hasFlowNodeId(body, targetId, depth + 1)) return true;
    if (isRecord(body) && Array.isArray(body.nodes) && hasFlowNodeId(body.nodes, targetId, depth + 1)) return true;
  }
  return false;
}

/**
 * Gracefully reads `STANDALONE_SHOPIFY_RECIPE_CATALOG` when exported by
 * `@archwayai/flows-extensions` (whether absent, 4 entries, or 10 entries)
 * without depending on unmerged package exports.
 */
export function readStandaloneShopifyRecipeTemplates(
  extensionsModule: Record<string, unknown> = flowsExtensions as unknown as Record<string, unknown>,
): FlowTemplateDescriptor[] {
  const rawCatalog = extensionsModule.STANDALONE_SHOPIFY_RECIPE_CATALOG;
  if (!Array.isArray(rawCatalog)) return [];
  const results: FlowTemplateDescriptor[] = [];
  for (const entry of rawCatalog) {
    if (!isRecord(entry) || typeof entry.slug !== 'string' || !entry.slug.trim()) continue;
    const slug = entry.slug.trim();
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : slug;
    const description =
      typeof entry.description === 'string' && entry.description.trim()
        ? entry.description.trim()
        : typeof entry.summary === 'string' && entry.summary.trim()
          ? entry.summary.trim()
          : '';
    const category =
      typeof entry.category === 'string' && entry.category.trim() ? entry.category.trim() : 'orders';
    const rawApps = Array.isArray(entry.apps)
      ? entry.apps
      : Array.isArray(entry.connectors)
        ? entry.connectors
        : ['shopify'];
    const apps = rawApps.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    const rawTags = Array.isArray(entry.tags)
      ? entry.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [category, 'shopify-standalone'];
    let definition: unknown = null;
    if (typeof entry.buildDefinition === 'function') {
      try {
        definition = (entry.buildDefinition as () => unknown)();
      } catch {
        continue;
      }
    } else if (isRecord(entry.definition)) {
      definition = entry.definition;
    }
    if (!isRecord(definition)) continue;
    results.push({
      id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : slug,
      slug,
      title,
      description,
      category,
      apps: apps.length > 0 ? apps : ['shopify'],
      tags: rawTags,
      definition: structuredClone(definition) as unknown as FlowTemplateDescriptor['definition'],
    });
  }
  return results;
}

const coreTemplates = listFlowTemplates();
const connectorTemplates: FlowTemplateDescriptor[] = TOP25_STARTER_TEMPLATES.map(tpl => ({
  id: tpl.slug,
  slug: tpl.slug,
  title: tpl.title,
  description: tpl.description,
  category: tpl.category,
  apps: [...tpl.connectors],
  tags: [tpl.category, 'connector-pack'],
  definition: structuredClone(tpl.definition),
}));
const standaloneShopifyTemplates = readStandaloneShopifyRecipeTemplates();
const templatesBySlug = new Map<string, FlowTemplateDescriptor>();
for (const template of [...coreTemplates, ...connectorTemplates, ...standaloneShopifyTemplates]) {
  if (!templatesBySlug.has(template.slug)) {
    templatesBySlug.set(template.slug, template);
  }
}
const templates: readonly FlowTemplateDescriptor[] = [...templatesBySlug.values()];
export const STANDALONE_FLOWS: readonly StudioFlow[] = templates.map(template => template.definition as unknown as StudioFlow);
export function listAllStudioTemplates(): FlowTemplateDescriptor[] {
  return structuredClone([...templates]);
}
export function getStudioTemplate(slug: string): FlowTemplateDescriptor | undefined {
  const found = templates.find(entry => entry.slug === slug);
  return found ? structuredClone(found) : undefined;
}

export function createStandaloneDataSource(): StudioDataSource {
  const copies = new Map<string, string>();
  const flows = new Map(STANDALONE_FLOWS.map(flow => [flow.slug, structuredClone(flow)]));
  const statuses = new Map<string, 'active' | 'inactive' | 'draft'>();
  const versions = new Map<string, StudioFlowVersion[]>();
  const loadedVersionBySlug = new Map<string, string>();
  const runs = new Map<string, StudioRun>();
  let sequence = 0;
  const get = (slug: string): StudioFlow => { const flow = flows.get(slug); if (!flow) throw new Error(`Automation not found: ${slug}`); return flow; };
  const run = (id: string): StudioRun => { const value = runs.get(id); if (!value) throw new Error(`Run not found: ${id}`); return value; };
  const save = (flow: StudioFlow) => {
    if (scanRawSecrets(flow).length) throw new Error('Raw secrets are forbidden in automation definitions');
    const snapshot = structuredClone(flow);
    const history = versions.get(flow.slug) ?? [];
    const version = history.length + 1;
    const versionId = `${flow.slug}-v${version}`;
    history.push({ id: versionId, version, createdAt: new Date().toISOString(), contentSha256: sha256Hex(canonicalizeJson(snapshot)), definition: snapshot, published: false });
    versions.set(flow.slug, history);
    flows.set(flow.slug, structuredClone(snapshot));
    loadedVersionBySlug.set(flow.slug, versionId);
    return { flow: structuredClone(snapshot), versionId };
  };
  return {
    blocksUnavailableOptionalSteps: true,
    async listFlowSummaries() {
      // The only runs without a server are test runs, newest last.
      const newest = new Map([...runs.values()].map(item => [item.flowSlug, item]));
      return [...flows.values()].map(flow => {
        const last = newest.get(flow.slug);
        const { type, eventName, provider } = flow.trigger;
        return {
          slug: flow.slug,
          title: flow.title,
          ...(flow.description ? { description: flow.description } : {}),
          status: statuses.get(flow.slug) ?? (versions.get(flow.slug)?.some(v => v.published) ? 'active' : 'draft'),
          trigger: { type, ...(typeof eventName === 'string' ? { eventName } : {}), ...(typeof provider === 'string' ? { provider } : {}) },
          lastRun: last ? { id: last.id, status: last.status, ...(last.startedAt ? { startedAt: last.startedAt } : {}), ...(last.errorSummary ? { errorSummary: last.errorSummary } : {}), dryRun: true } : null,
        };
      });
    },
    async listFlows() { return structuredClone([...flows.values()]); },
    async getFlow(slug) { return structuredClone(get(slug)); },
    getLoadedVersionId: slug => loadedVersionBySlug.get(slug),
    async getServerPinData(slug) { return structuredClone(get(slug).pinData ?? {}); },
    async listTemplates() { return structuredClone([...templates]); },
    copiedFrom: slug => copies.get(slug),
    async createFlowFromTemplate(templateSlug, newSlug, title) {
      const template = templates.find(entry => entry.slug === templateSlug);
      if (!template) throw new Error('Template not found');
      if (!/^[a-z][a-z0-9-]{1,62}$/.test(newSlug)) throw new Error('Choose a valid automation slug');
      if (flows.has(newSlug)) throw Object.assign(new Error(`Automation slug "${newSlug}" already exists.`), { status: 409 });
      if (!title.trim()) throw new Error('Title is required');
      const saved = save(layoutTemplateCopy({ ...structuredClone(template.definition) as unknown as StudioFlow, slug: newSlug, title: title.trim() }));
      copies.set(newSlug, template.title);
      return saved.flow;
    },
    async createNewFlow(flow) {
      if (!/^[a-z][a-z0-9-]{1,62}$/.test(flow.slug)) throw new Error('Choose a valid automation slug');
      if (flows.has(flow.slug)) {
        throw Object.assign(new Error(`Automation slug "${flow.slug}" already exists.`), { status: 409 });
      }
      return save(stampNewFlowDirection(flow)).flow;
    },
    async saveDraft(flow) { return save(flow).flow; },
    async saveDraftWithVersion(flow) { return save(flow); },
    async listVersions(slug) { get(slug); return structuredClone(versions.get(slug) ?? []); },
    async publishFlow(slug, versionId) {
      const current = get(slug);
      const selected = versionId ? (versions.get(slug) ?? []).find(v => v.id === versionId) : undefined;
      if (versionId && !selected) throw new Error('Version not found');
      const definition = selected?.definition ?? current;
      const missing = inspectFlowUnavailableOptionalSteps(definition);
      if (missing.length) {
        const names = missing.map(step => `${step.appName} · ${step.name}`).join(', ');
        throw new Error(`Replace unavailable steps before publishing this draft: ${names}.`);
      }
      const placeholders = findMigrationPlaceholderNodes(definition);
      if (placeholders.length > 0) {
        const names = placeholders.map(step => step.title).join(', ');
        throw new Error(`Replace or remove unresolved migration placeholders before publishing: ${names}.`);
      }
      const manualReviews = findManualReviewItems(definition);
      if (manualReviews.length > 0) {
        const names = manualReviews.map(item => item.title).join(', ');
        throw new Error(`Review and mark migration items as reviewed before publishing: ${names}.`);
      }
      const validation = validateFlowDefinition(definition, { strict: true, toolSchemas: buildStudioToolSchemas() });
      if (!validation.ok) throw new Error(`Cannot publish invalid automation: ${validation.findings.map(f => f.message).join('; ')}`);
      if (!selected) save(current);
      const saved = versions.get(slug) ?? [];
      const published = selected ?? saved.at(-1)!;
      for (const version of saved) version.published = version.id === published.id;
      flows.set(slug, structuredClone(published.definition));
      statuses.set(slug, 'active');
      loadedVersionBySlug.set(slug, published.id);
    },
    async setFlowStatus(slug, status) {
      get(slug);
      statuses.set(slug, status === 'paused' ? 'inactive' : status);
    },
    async deleteFlow(slug) {
      get(slug);
      flows.delete(slug);
      statuses.delete(slug);
      versions.delete(slug);
      loadedVersionBySlug.delete(slug);
    },
    async setPinData(slug, nodeId, payload) {
      if (['__proto__', 'constructor', 'prototype'].includes(nodeId)) throw new Error('Reserved node ID');
      const flow = get(slug);
      const pinData = { ...flow.pinData };
      if (payload === null) {
        delete pinData[nodeId];
        flows.set(slug, { ...flow, pinData });
        return;
      }
      if (nodeId !== flow.trigger.id && !hasFlowNodeId(flow.nodes, nodeId)) throw new Error('Node not found');
      if (scanRawSecrets(payload).length) throw new Error('Raw secrets are forbidden in pin data');
      Object.defineProperty(pinData, nodeId, { value: structuredClone(payload), writable: true, enumerable: true, configurable: true });
      flows.set(slug, { ...flow, pinData });
    },
    async listRuns(filters = {}) { const statuses = filters.status?.split(','); return structuredClone([...runs.values()].filter(item => (!filters.flow || item.flowSlug === filters.flow) && (!statuses || statuses.includes(item.status))).reverse()); },
    async getRun(id) { return structuredClone(run(id)); },
    async getRunSteps(id) { return structuredClone(run(id).steps ?? []); },
    async replayRun() { throw new Error('Running a step again needs a connected server.'); },
    async simulateFlow(slug, options) {
      if (options?.triggerPayload !== undefined && scanRawSecrets(options.triggerPayload).length) {
        throw new Error('Raw secrets are forbidden in trigger payloads');
      }
      const definition = get(slug);
      const started = new Date();
      const result = await simulateFlowDryRun(definition, {
        strictKernelExpr: true,
        ...(options?.triggerPayload !== undefined ? { triggerPayload: options.triggerPayload } : {}),
      });
      const finished = new Date();
      const analysis = analyzeSimulationInconclusiveProvenance({
        definition,
        steps: result.steps,
        resolveExecutionKind: step =>
          resolveAuthoritativeExecutionKind(normalizeSimulationStepPayload(step)),
        explicitInconclusive: result.provenanceSummary?.inconclusive,
      });
      const inconclusiveSet = new Set(analysis.inconclusive);
      const enrichedSteps = result.steps.map(step => {
        const deps = analysis.inconclusiveByStep.get(step.nodeId);
        const isInc = step.inconclusive === true || inconclusiveSet.has(step.nodeId);
        return {
          ...step,
          ...(isInc ? { inconclusive: true } : {}),
          ...(deps && deps.length > 0 && !(step.dependsOnSyntheticSteps && step.dependsOnSyntheticSteps.length > 0)
            ? { dependsOnSyntheticSteps: [...deps] }
            : {}),
        };
      });
      const enrichedProvenanceSummary = result.provenanceSummary
        ? {
            ...result.provenanceSummary,
            ...(analysis.inconclusive.length > 0 ? { inconclusive: [...analysis.inconclusive] } : {}),
          }
        : undefined;
      const verification = computeSimulationVerificationSummary({
        ...result,
        steps: enrichedSteps,
        ...(enrichedProvenanceSummary ? { provenanceSummary: enrichedProvenanceSummary } : {}),
      });
      const normalized = normalizeSimulationPayload({
        ...result,
        steps: enrichedSteps,
        ...(enrichedProvenanceSummary ? { provenanceSummary: enrichedProvenanceSummary } : {}),
        requiredFixtures: [...analysis.requiredFixtures],
        liveProviderVerified: verification.liveProviderVerified,
        simulatedDecisionPathVerified: verification.simulatedDecisionPathVerified,
      });
      const value: StudioRun = {
        id: `dry-run-${++sequence}`,
        flowSlug: slug,
        status: result.finalStatus,
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: finished.getTime() - started.getTime(),
        dryRun: true,
        executedExternalWrites: result.executedExternalWrites,
        ...(normalized.liveProviderVerified !== undefined
          ? { liveProviderVerified: normalized.liveProviderVerified }
          : {}),
        ...(normalized.simulatedDecisionPathVerified !== undefined
          ? { simulatedDecisionPathVerified: normalized.simulatedDecisionPathVerified }
          : {}),
        ...(normalized.requiredFixtures !== undefined
          ? { requiredFixtures: normalized.requiredFixtures }
          : {}),
        ...(normalized.provenanceSummary !== undefined
          ? { provenanceSummary: normalized.provenanceSummary }
          : {}),
        ...(normalized.pinWarnings !== undefined ? { pinWarnings: normalized.pinWarnings } : {}),
        steps: normalized.steps,
        ...(result.webhookResponse ? { webhookResponse: result.webhookResponse } : {}),
        ...(result.error ? { errorSummary: result.error } : {}),
      };
      runs.set(value.id, value);
      return structuredClone(value);
    },
    async testStep(slug, nodeId, options = {}) {
      const def = options.definition ?? get(slug);
      return simulateSingleStep(def, nodeId, {
        strictKernelExpr: true,
        ...(options.pinData ? { pinData: options.pinData } : {}),
        ...(options.triggerPayload !== undefined ? { triggerPayload: options.triggerPayload } : {}),
        ...(options.ignoreTargetPin !== undefined ? { ignoreTargetPin: options.ignoreTargetPin } : {}),
      });
    },
    async draftWithCopilot(request: StudioCopilotDraftRequest): Promise<StudioCopilotDraftResponse> {
      const result = await generateSchemaLockedFlowDraft(request, {
        manifests: DEFAULT_STUDIO_MANIFESTS as unknown as ExtensionManifest[],
      });
      if (!result.ok) throw new Error(result.error);
      return {
        ...result,
        definition: result.definition as unknown as StudioFlow,
      };
    },
    async listExtensions() { return structuredClone(DEFAULT_STUDIO_MANIFESTS) as ExtensionManifest[]; },
  };
}
export const standaloneDataSource = createStandaloneDataSource();
