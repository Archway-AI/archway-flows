import {
  importN8nWorkflow,
  isN8nWorkflowDocument,
  scanRawSecrets,
  validateFlowDefinition,
  type N8nImportResult,
} from '@archwayai/flows-config';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import { validateStudioUiMetadata } from './graph';
import type { StudioDataSource, StudioFlow } from './types';

ensureBrowserBuffer();

export function isNameTaken(reason: unknown): boolean {
  return reason instanceof Error && (reason as { status?: number }).status === 409;
}

/** A new automation with one empty step. The choice is a trigger type, or `webhook:<provider>`. */
export function blankAutomation(name: string, address: string, choice: string): StudioFlow {
  const title = name.trim() || 'Untitled automation';
  const wanted = address.trim() || title.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  const slug = /^[a-z][a-z0-9-]{1,62}$/.test(wanted) ? wanted : `flow-${Date.now().toString(36)}`;
  const [type = 'manual', provider] = choice.split(':');
  const extras: Record<string, Record<string, unknown>> = {
    webhook: provider ? { provider } : {},
    schedule: { cron: '0 9 * * *', timezone: 'UTC' },
    form: { authMode: 'public_signed', title, submitLabel: 'Submit', fields: [{ name: 'summary', label: 'Summary', type: 'string', required: true }] },
    chat: { authMode: 'public_signed', welcomeMessage: 'How can I help?', maxMessageBytes: 4096 },
  };
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title,
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type, ...extras[type] },
    nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
}

export type ImportPreview =
  | { kind: 'n8n'; result: N8nImportResult }
  | { kind: 'native'; definition: StudioFlow }
  /** `message` is for anyone. `detail` is what a developer needs to fix the file. */
  | { kind: 'error'; message: string; detail?: string };

const NOT_AN_EXPORT = 'This is not an export from n8n or an Archway automation file.';

export function readImport(text: string, address: string): ImportPreview | null {
  if (!text.trim()) return null;
  const slug = address.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (isN8nWorkflowDocument(parsed)) {
      return { kind: 'n8n', result: importN8nWorkflow(parsed, slug ? { slug } : {}) };
    }
    const file = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    if (file?.schema !== 'archway.flows.definition.v1') {
      return { kind: 'error', message: NOT_AN_EXPORT, detail: 'Expected an n8n workflow export or an archway.flows.definition.v1 document.' };
    }
    if (
      typeof file.slug !== 'string' ||
      typeof file.title !== 'string' ||
      !file.trigger ||
      typeof file.trigger !== 'object' ||
      Array.isArray(file.trigger) ||
      !Array.isArray(file.nodes) ||
      !Array.isArray(file.edges)
    ) {
      return { kind: 'error', message: 'Parts of this file are missing.', detail: 'It must include slug, title, trigger, nodes, and edges.' };
    }
    if (scanRawSecrets(parsed).length > 0) {
      return { kind: 'error', message: 'This file contains a password or key. Remove it, then import the file again.', detail: 'Raw secrets are forbidden in definitions. Use a $secretRef.' };
    }
    const layoutProblem = validateStudioUiMetadata(file.ui);
    if (layoutProblem) {
      return { kind: 'error', message: 'The layout saved in this file cannot be read.', detail: layoutProblem };
    }
    const definition = structuredClone(parsed as StudioFlow);
    if (slug) definition.slug = slug;
    const check = validateFlowDefinition(definition, { strict: true });
    if (!check.ok) {
      const first = check.findings.find(finding => finding.severity === 'error');
      return { kind: 'error', message: 'A problem in this file stops it from being saved.', detail: first ? `${first.rule}: ${first.message}` : undefined };
    }
    return { kind: 'native', definition };
  } catch (reason) {
    return { kind: 'error', message: NOT_AN_EXPORT, detail: reason instanceof Error ? reason.message : undefined };
  }
}

/** Saves an imported automation. Without a chosen address name it takes the next free one. */
export async function saveImported(source: StudioDataSource, imported: StudioFlow, address: string): Promise<StudioFlow> {
  const candidate = structuredClone(imported);
  if (!source.createNewFlow) return source.saveDraft(candidate);
  if (address.trim()) return source.createNewFlow({ ...candidate, slug: address.trim() });
  const taken = new Set((await source.listFlowSummaries()).map(flow => flow.slug));
  let suffix = 1;
  let slug = candidate.slug;
  const next = () => `${candidate.slug.slice(0, 56)}-${++suffix}`;
  while (taken.has(slug)) slug = next();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await source.createNewFlow({ ...structuredClone(candidate), slug });
    } catch (reason) {
      if (!isNameTaken(reason)) throw reason;
      slug = next();
    }
  }
  throw new Error('No free address name was found. Choose one under For developers.');
}
