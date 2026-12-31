import { isN8nWorkflowDocument, scanRawSecrets, validateFlowDefinition } from '@archwayai/flows-config';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import { validateStudioUiMetadata } from './graph';
import { attachInlineUnbroughtNotes, MAX_IMPORT_FILE_BYTES, previewStudioImport, utf8ByteLength, type StudioFlowImportSuccessOrBlocked } from './import-flow';
import { hasForbiddenKeys } from './trigger-tester';
import type { StudioFlow } from './types';

ensureBrowserBuffer();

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
    email: { includeAttachments: true },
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
  | StudioFlowImportSuccessOrBlocked
  | { kind: 'native'; definition: StudioFlow }
  /** Both the problem and its location are visible beside the input. */
  | { kind: 'error'; message: string; detail?: string };

export const TOO_LARGE = 'Choose a readable file no larger than 1 MiB.';
export const NOT_AN_EXPORT = 'Use an n8n, Shopify Flow or Archway definition.';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** An export from another tool, read with the same checks as the import window. */
function readExport(tab: 'n8n' | 'shopify', rawText: string, slug: string): ImportPreview {
  const preview = previewStudioImport({ tab, rawText, ...(slug ? { slug } : {}) });
  if (preview.kind === 'flow') {
    if (preview.sourceName) {
      return preview.definition
        ? { ...preview, definition: attachInlineUnbroughtNotes(preview.definition, preview.credentialMappings) }
        : preview;
    }
    const [first] = preview.errors;
    if (first?.code === 'INVALID_SLUG') return { kind: 'error', message: 'This address name cannot be used.', detail: first.message };
    return { kind: 'error', message: NOT_AN_EXPORT, detail: first?.message ?? 'No workflow was found in the file.' };
  }
  return { kind: 'error', message: NOT_AN_EXPORT };
}

export function readImport(text: string, address: string): ImportPreview | null {
  if (!text.trim()) return null;
  const slug = address.trim();
  if (utf8ByteLength(text) > MAX_IMPORT_FILE_BYTES) return { kind: 'error', message: TOO_LARGE };
  try {
    const parsed: unknown = JSON.parse(text);
    const file = isObject(parsed) ? parsed : null;
    // Steps under `nodes` are not enough. Only an n8n export says how they connect in an object.
    if (isN8nWorkflowDocument(parsed) && isObject(file?.connections)) return readExport('n8n', text, slug);
    if (file?.schema !== 'archway.flows.definition.v1') {
      return file ? readExport('shopify', text, slug) : { kind: 'error', message: NOT_AN_EXPORT, detail: 'The file must contain a workflow object.' };
    }
    if (hasForbiddenKeys(parsed)) {
      return { kind: 'error', message: 'This file cannot be used.', detail: 'It contains a forbidden property key.' };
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
    if (!(reason instanceof SyntaxError)) return { kind: 'error', message: NOT_AN_EXPORT };
    // Never echo parser excerpts, which can contain credentials.
    const position = /position (\d+)/i.exec(reason.message)?.[1];
    const offset = position ? Number(position) : /end of JSON/i.test(reason.message) ? text.length : undefined;
    const lines = offset === undefined ? null : text.slice(0, offset).split(/\r\n?|\n/);
    const at = lines ? ` at line ${lines.length}, column ${lines.at(-1)!.length + 1}` : '';
    const problem = offset === text.length ? 'The file ends before the JSON is complete' : 'Check the punctuation and quotes';
    return { kind: 'error', message: 'Finish the JSON before importing.', detail: problem + at + '.' };
  }
}
