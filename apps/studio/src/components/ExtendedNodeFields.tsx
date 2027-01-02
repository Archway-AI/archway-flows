'use client';

import { Checkbox, Disclosure } from '@archwayai/ui/ui';
import {
  AGENT_EXECUTION_LIMITS,
  AGENT_LOOP_EXECUTION_LIMITS,
  isStudioGovernedAgentNode,
  LLM_MAX_COST_USD,
  LLM_MAX_TOKENS,
  LLM_PROVIDERS,
} from '@archwayai/flows-config';
import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { useState } from 'react';
import type { StudioNode } from '../lib/types';
import type { UpstreamPath } from '../lib/upstream-schema';
import type { ConnectedAccount } from '../lib/wave5c-api';
import type { BrowserWasmKernel } from '../lib/wasm-preview';
import { EditorSelect } from './EditorSelect';
import { ExpressionEditor } from './ExpressionEditor';
import { TemplateExpressionField } from './ExpressionInput';
import type { ExpressionSuggestion } from '../lib/expression-autocomplete';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exprOf(value: unknown): string | undefined {
  return isRecord(value) && typeof value.$expr === 'string' && Object.keys(value).length === 1
    ? value.$expr
    : undefined;
}

function isSecretRefObj(value: unknown): boolean {
  return isRecord(value) && typeof value.$secretRef === 'string';
}

interface ExprContextProps {
  expressionPaths: readonly UpstreamPath[];
  allowedIds: ReadonlySet<string>;
  previewContext: Record<string, unknown>;
  wasmKernel: BrowserWasmKernel | null;
}

interface KvEntry {
  readonly id: string;
  readonly key: string;
  readonly value: string;
  readonly isExpr: boolean;
}

function entriesFromRecord(record: unknown, skipSecretRefs = false): KvEntry[] {
  if (!isRecord(record)) return [];
  const out: KvEntry[] = [];
  let index = 0;
  for (const [key, raw] of Object.entries(record)) {
    if (skipSecretRefs && isSecretRefObj(raw)) continue;
    const expr = exprOf(raw);
    out.push({
      id: `kv_${++index}`,
      key,
      value: expr !== undefined ? expr : typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''),
      isExpr: expr !== undefined,
    });
  }
  return out;
}

function kvRowsSignature(rows: readonly KvEntry[]): string {
  return JSON.stringify(
    rows
      .filter(row => row.key.trim().length > 0)
      .map(row => [row.key.trim(), row.value, row.isExpr]),
  );
}

function parseUrlQueryParams(rawUrl: unknown): { readonly editable: boolean; readonly base: string; readonly params: KvEntry[] } {
  if (typeof rawUrl !== 'string') return { editable: false, base: '', params: [] };
  try {
    const parsed = new URL(rawUrl);
    const params: KvEntry[] = [];
    let index = 0;
    parsed.searchParams.forEach((value, key) => {
      params.push({ id: `qp_${++index}`, key, value, isExpr: false });
    });
    const base = `${parsed.origin}${parsed.pathname}${parsed.hash}`;
    return { editable: true, base, params };
  } catch {
    return { editable: false, base: rawUrl, params: [] };
  }
}

function applyUrlQueryParams(rawUrl: string, params: readonly KvEntry[]): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.search = '';
    for (const row of params) {
      const key = row.key.trim();
      if (!key) continue;
      parsed.searchParams.append(key, row.value);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function BodyEditor({
  label,
  value,
  disabled,
  onChange,
  exprCtx,
}: {
  label: string;
  value: unknown;
  disabled: boolean;
  onChange: (next: unknown) => void;
  exprCtx: ExprContextProps;
}) {
  const initialMode =
    value === undefined
      ? 'none'
      : exprOf(value) !== undefined
        ? 'expr'
        : typeof value === 'string'
          ? 'text'
          : 'json';
  const [mode, setMode] = useState<'none' | 'json' | 'text' | 'expr'>(initialMode);
  const [jsonText, setJsonText] = useState(() =>
    value !== undefined && typeof value !== 'string' && exprOf(value) === undefined
      ? JSON.stringify(value, null, 2)
      : '{\n  \n}',
  );
  const [jsonError, setJsonError] = useState('');

  const effectiveMode =
    value === undefined && mode !== 'none'
      ? mode
      : exprOf(value) !== undefined
        ? 'expr'
        : mode;

  return (
    <div className="studio-field">
      <div className="studio-field-heading">
        <span className="studio-field-label">{label}</span>
        <div className="studio-segmented" role="group" aria-label={`${label} format`}>
          {(['none', 'json', 'text', 'expr'] as const).map(option => (
            <button
              key={option}
              type="button"
              className="studio-segment-btn"
              disabled={disabled}
              aria-pressed={effectiveMode === option}
              onClick={() => {
                setMode(option);
                setJsonError('');
                if (option === 'none') {
                  onChange(undefined);
                } else if (option === 'expr') {
                  onChange({ $expr: exprOf(value) ?? 'trigger' });
                } else if (option === 'text') {
                  onChange(typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value));
                } else {
                  const seed =
                    value !== undefined && typeof value !== 'string' && exprOf(value) === undefined
                      ? value
                      : {};
                  setJsonText(JSON.stringify(seed, null, 2));
                  onChange(seed);
                }
              }}
            >
              {option === 'none' ? 'None' : option === 'json' ? 'JSON' : option === 'text' ? 'Text' : 'Expression'}
            </button>
          ))}
        </div>
      </div>

      {effectiveMode === 'expr' && (
        <ExpressionEditor
          label={`${label} expression`}
          value={exprOf(value) ?? ''}
          disabled={disabled}
          paths={exprCtx.expressionPaths}
          allowedIds={exprCtx.allowedIds}
          previewContext={exprCtx.previewContext}
          wasmKernel={exprCtx.wasmKernel}
          onChange={nextExpr => onChange({ $expr: nextExpr })}
        />
      )}

      {effectiveMode === 'text' && (
        <textarea
          aria-label={`${label} text`}
          className="studio-textarea mono"
          rows={4}
          disabled={disabled}
          value={typeof value === 'string' ? value : ''}
          onChange={event => onChange(event.target.value)}
        />
      )}

      {effectiveMode === 'json' && (
        <>
          <textarea
            aria-label={`${label} JSON`}
            className="studio-textarea mono"
            rows={5}
            spellCheck={false}
            disabled={disabled}
            value={jsonText}
            onChange={event => {
              const raw = event.target.value;
              setJsonText(raw);
              if (!raw.trim()) {
                setJsonError('');
                onChange(undefined);
                return;
              }
              try {
                const parsed: unknown = JSON.parse(raw);
                setJsonError('');
                onChange(parsed);
              } catch {
                setJsonError('Enter valid JSON for the body.');
              }
            }}
          />
          {jsonError && (
            <p className="studio-error" role="alert">
              {jsonError}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function KeyValueRecordEditor({
  label,
  addLabel,
  keyPlaceholder,
  valuePlaceholder,
  rows,
  disabled,
  allowExpr = true,
  onUpdateRows,
}: {
  label: string;
  addLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  rows: readonly KvEntry[];
  disabled: boolean;
  allowExpr?: boolean;
  onUpdateRows: (next: KvEntry[]) => void;
}) {
  const [seq, setSeq] = useState(100);
  const addRow = () => {
    const id = `row_${seq + 1}`;
    setSeq(value => value + 1);
    onUpdateRows([...rows, { id, key: '', value: '', isExpr: false }]);
  };
  return (
    <div className="studio-field">
      <div className="studio-field-heading">
        <span className="studio-field-label">{label}</span>
        <button type="button" className="studio-button" disabled={disabled} onClick={addRow}>
          <span>{addLabel}</span>
        </button>
      </div>
      {rows.length > 0 && (
        <div className="studio-kv-list">
          {rows.map(row => (
            <div key={row.id} className="studio-kv-row">
              <input
                className="studio-input"
                aria-label={`${label} name`}
                placeholder={keyPlaceholder}
                disabled={disabled}
                value={row.key}
                onChange={event =>
                  onUpdateRows(rows.map(item => (item.id === row.id ? { ...item, key: event.target.value } : item)))
                }
              />
              <input
                className={`studio-input${row.isExpr ? ' mono' : ''}`}
                aria-label={`${label} value`}
                placeholder={row.isExpr ? 'trigger.id' : valuePlaceholder}
                disabled={disabled}
                value={row.value}
                onChange={event =>
                  onUpdateRows(rows.map(item => (item.id === row.id ? { ...item, value: event.target.value } : item)))
                }
              />
              {allowExpr && (
                <button
                  type="button"
                  className="studio-button"
                  disabled={disabled}
                  aria-pressed={row.isExpr}
                  title="Toggle expression ($expr)"
                  onClick={() =>
                    onUpdateRows(rows.map(item => (item.id === row.id ? { ...item, isExpr: !item.isExpr } : item)))
                  }
                >
                  {row.isExpr ? '$expr' : 'Text'}
                </button>
              )}
              <button
                type="button"
                className="studio-button"
                disabled={disabled}
                aria-label={`Remove ${label.toLowerCase()} ${row.key || row.id}`}
                onClick={() => onUpdateRows(rows.filter(item => item.id !== row.id))}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function HttpExtrasFields({
  node,
  disabled,
  onChange,
  exprCtx,
}: {
  node: StudioNode;
  disabled: boolean;
  onChange: (next: StudioNode) => void;
  exprCtx: ExprContextProps;
}) {
  const urlQuery = parseUrlQueryParams(node.url);
  const externalQuerySig = kvRowsSignature(urlQuery.params);
  const [queryRows, setQueryRows] = useState<KvEntry[]>(() => urlQuery.params);
  const [syncedQuerySig, setSyncedQuerySig] = useState<string>(externalQuerySig);
  if (syncedQuerySig !== externalQuerySig) {
    setSyncedQuerySig(externalQuerySig);
    setQueryRows(urlQuery.params);
  }

  const externalHeaders = entriesFromRecord(node.headers, true);
  const externalHeaderSig = kvRowsSignature(externalHeaders);
  const [headerRows, setHeaderRows] = useState<KvEntry[]>(() => externalHeaders);
  const [syncedHeaderSig, setSyncedHeaderSig] = useState<string>(externalHeaderSig);
  if (syncedHeaderSig !== externalHeaderSig) {
    setSyncedHeaderSig(externalHeaderSig);
    setHeaderRows(externalHeaders);
  }

  const commitQueryRows = (nextRows: KvEntry[]) => {
    setQueryRows(nextRows);
    const nextSig = kvRowsSignature(nextRows);
    if (nextSig === externalQuerySig || typeof node.url !== 'string') return;
    const nextUrl = applyUrlQueryParams(node.url, nextRows);
    setSyncedQuerySig(nextSig);
    onChange({ ...node, url: nextUrl });
  };

  const commitHeaderRows = (nextRows: KvEntry[]) => {
    setHeaderRows(nextRows);
    const nextSig = kvRowsSignature(nextRows);
    if (nextSig === externalHeaderSig) return;
    const existing = isRecord(node.headers) ? node.headers : {};
    const preservedAuth: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(existing)) {
      if (isSecretRefObj(val)) preservedAuth[key] = val;
    }
    const merged: Record<string, unknown> = { ...preservedAuth };
    for (const row of nextRows) {
      const name = row.key.trim();
      if (!name) continue;
      if (Object.keys(preservedAuth).some(k => k.toLowerCase() === name.toLowerCase())) continue;
      merged[name] = row.isExpr ? { $expr: row.value } : row.value;
    }
    const nextNode: StudioNode = { ...node };
    if (Object.keys(merged).length > 0) nextNode.headers = merged;
    else delete nextNode.headers;
    setSyncedHeaderSig(nextSig);
    onChange(nextNode);
  };

  return (
    <>
      {urlQuery.editable ? (
        <KeyValueRecordEditor
          label="Query parameters"
          addLabel="Add param"
          keyPlaceholder="status"
          valuePlaceholder="open"
          rows={queryRows}
          disabled={disabled}
          allowExpr={false}
          onUpdateRows={commitQueryRows}
        />
      ) : (
        <p className="studio-muted">Query parameters are edited inside the URL expression above.</p>
      )}

      <KeyValueRecordEditor
        label="Custom headers"
        addLabel="Add header"
        keyPlaceholder="X-Custom-Header"
        valuePlaceholder="value"
        rows={headerRows}
        disabled={disabled}
        allowExpr
        onUpdateRows={commitHeaderRows}
      />

      <BodyEditor
        label="Request body"
        value={node.body}
        disabled={disabled}
        exprCtx={exprCtx}
        onChange={nextBody => {
          const nextNode: StudioNode = { ...node };
          if (nextBody === undefined) delete nextNode.body;
          else nextNode.body = nextBody;
          onChange(nextNode);
        }}
      />
    </>
  );
}

interface EditableFormField {
  name: string;
  label: string;
  type: 'string' | 'textarea' | 'number' | 'boolean' | 'email' | 'select';
  required: boolean;
  options?: string[];
}

const FORM_FIELD_TYPES: ReadonlyArray<{ readonly value: EditableFormField['type']; readonly label: string }> = [
  { value: 'string', label: 'Text' },
  { value: 'textarea', label: 'Text area' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Checkbox' },
  { value: 'email', label: 'Email' },
  { value: 'select', label: 'Select' },
];

function normalizeFormFieldsList(raw: unknown): EditableFormField[] {
  if (!Array.isArray(raw)) return [];
  const out: EditableFormField[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawType = typeof entry.type === 'string' ? entry.type : 'string';
    const type: EditableFormField['type'] =
      rawType === 'textarea' || rawType === 'number' || rawType === 'boolean' || rawType === 'email' || rawType === 'select'
        ? rawType
        : 'string';
    out.push({
      name: typeof entry.name === 'string' ? entry.name : `field_${out.length + 1}`,
      label: typeof entry.label === 'string' ? entry.label : typeof entry.name === 'string' ? entry.name : `Field ${out.length + 1}`,
      type,
      required: entry.required === true,
      ...(type === 'select'
        ? {
            options: Array.isArray(entry.options)
              ? entry.options.filter((item): item is string => typeof item === 'string')
              : ['Option 1'],
          }
        : {}),
    });
  }
  return out;
}

export function FormFieldsEditor({
  node,
  disabled,
  onChange,
}: {
  node: StudioNode;
  disabled: boolean;
  onChange: (next: StudioNode) => void;
}) {
  const fields = normalizeFormFieldsList(node.fields);

  const commitFields = (nextFields: EditableFormField[]) => {
    onChange({
      ...node,
      fields: nextFields.map(field => ({
        name: field.name,
        label: field.label,
        type: field.type,
        required: field.required,
        ...(field.type === 'select' ? { options: field.options && field.options.length > 0 ? field.options : ['Option 1'] } : {}),
      })),
    });
  };

  const addField = () => {
    const existing = new Set(fields.map(item => item.name));
    let n = fields.length + 1;
    while (existing.has(`field_${n}`)) n += 1;
    commitFields([
      ...fields,
      { name: `field_${n}`, label: `Field ${n}`, type: 'string', required: false },
    ]);
  };

  return (
    <div className="studio-form-list mt-4">
      <div className="studio-field-heading">
        <span>Form fields · {fields.length} configured</span>
        <button type="button" className="studio-button" disabled={disabled || fields.length >= 50} onClick={addField}>
          <span>Add field</span>
        </button>
      </div>
      <div className="studio-form-fields grid gap-3 mt-2">
        {fields.map((field, index) => (
          <div key={index} className="grid gap-2 rounded border border-ds-line p-3">
            <div className="studio-field-heading">
              <strong>{field.label || field.name || `Field ${index + 1}`}</strong>
              <button
                type="button"
                className="studio-button"
                disabled={disabled || fields.length <= 1}
                aria-label={`Remove form field ${field.label || field.name}`}
                onClick={() => commitFields(fields.filter((_, at) => at !== index))}
              >
                Remove
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="studio-field">
                <span className="studio-field-label">Label</span>
                <input
                  aria-label={`Field ${index + 1} label`}
                  className="studio-input"
                  disabled={disabled}
                  value={field.label}
                  onChange={event =>
                    commitFields(fields.map((item, at) => (at === index ? { ...item, label: event.target.value } : item)))
                  }
                />
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Field key</span>
                <input
                  aria-label={`Field ${index + 1} name`}
                  className="studio-input mono"
                  disabled={disabled}
                  value={field.name}
                  onChange={event =>
                    commitFields(fields.map((item, at) => (at === index ? { ...item, name: event.target.value } : item)))
                  }
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2 items-end">
              <label className="studio-field">
                <span className="studio-field-label">Type</span>
                <EditorSelect
                  aria-label={`Field ${index + 1} type`}
                  disabled={disabled}
                  value={field.type}
                  options={FORM_FIELD_TYPES}
                  onValueChange={selected => {
                    const nextType = selected as EditableFormField['type'];
                    commitFields(
                      fields.map((item, at) =>
                        at === index
                          ? {
                              ...item,
                              type: nextType,
                              ...(nextType === 'select'
                                ? { options: item.options && item.options.length > 0 ? item.options : ['Option 1', 'Option 2'] }
                                : { options: undefined }),
                            }
                          : item,
                      ),
                    );
                  }}
                />
              </label>
              <label className="studio-checkbox-row pb-2">
                <Checkbox
                  disabled={disabled}
                  checked={field.required}
                  onCheckedChange={checked =>
                    commitFields(fields.map((item, at) => (at === index ? { ...item, required: checked === true } : item)))
                  }
                />
                <span>Required</span>
              </label>
            </div>
            {field.type === 'select' && (
              <label className="studio-field">
                <span className="studio-field-label">Choices (comma separated)</span>
                <input
                  aria-label={`Field ${index + 1} options`}
                  className="studio-input"
                  disabled={disabled}
                  value={(field.options ?? []).join(', ')}
                  onChange={event => {
                    const parsed = event.target.value
                      .split(',')
                      .map(part => part.trim())
                      .filter(Boolean);
                    commitFields(
                      fields.map((item, at) =>
                        at === index ? { ...item, options: parsed.length > 0 ? parsed : ['Option 1'] } : item,
                      ),
                    );
                  }}
                />
              </label>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function EmailTriggerFields({
  node,
  disabled,
  connectedAccounts,
  onChange,
}: {
  node: StudioNode;
  disabled: boolean;
  connectedAccounts?: readonly ConnectedAccount[] | null;
  onChange: (next: StudioNode) => void;
}) {
  const allowlist = Array.isArray(node.fromAllowlist)
    ? node.fromAllowlist.filter((item): item is string => typeof item === 'string')
    : [];
  const [allowDraft, setAllowDraft] = useState(allowlist.join(', '));
  const [syncedAllow, setSyncedAllow] = useState<unknown>(node.fromAllowlist);
  if (syncedAllow !== node.fromAllowlist) {
    setSyncedAllow(node.fromAllowlist);
    setAllowDraft(allowlist.join(', '));
  }

  const updateField = (key: string, value: unknown) => {
    const next: StudioNode = { ...node };
    if (value === undefined || value === '') delete next[key];
    else next[key] = value;
    onChange(next);
  };

  const commitAllowlist = (raw: string) => {
    const parsed = raw
      .split(/[,\n]/)
      .map(entry => entry.trim())
      .filter(Boolean);
    setSyncedAllow(parsed.length > 0 ? parsed : undefined);
    updateField('fromAllowlist', parsed.length > 0 ? [...new Set(parsed)] : undefined);
  };

  const secretOptions = (connectedAccounts ?? []).filter(acc => acc.enabled && acc.credentialRef);

  return (
    <>
      <label className="studio-field">
        <span className="studio-field-label">Recipient address pattern</span>
        <input
          aria-label="Recipient address pattern"
          className="studio-input"
          disabled={disabled}
          placeholder="orders+*@example.com"
          value={typeof node.toAddressPattern === 'string' ? node.toAddressPattern : ''}
          onChange={event => updateField('toAddressPattern', event.target.value.trim() || undefined)}
        />
        <span className="studio-help">Optional wildcard pattern for the To address.</span>
      </label>

      <label className="studio-field">
        <span className="studio-field-label">Allowed senders</span>
        <textarea
          aria-label="Allowed senders"
          className="studio-textarea"
          rows={2}
          disabled={disabled}
          placeholder="alerts@vendor.com, @partner.example"
          value={allowDraft}
          onChange={event => setAllowDraft(event.target.value)}
          onBlur={event => commitAllowlist(event.target.value)}
        />
        <span className="studio-help">Comma or newline separated addresses or @domain entries.</span>
      </label>

      <label className="studio-checkbox-row">
        <Checkbox
          disabled={disabled}
          checked={node.includeAttachments !== false}
          onCheckedChange={checked => updateField('includeAttachments', checked === true)}
        />
        <span>Include email attachments</span>
      </label>

      <WebhookSecretRefField
        node={node}
        disabled={disabled}
        connectedAccounts={connectedAccounts}
        inputAriaLabel="Email signing secret reference"
        selectAriaLabel="Pick email signing secret"
        placeholder="connect:default/email_webhook_secret"
        onChange={onChange}
      />
    </>
  );
}

export function WebhookSecretRefField({
  node,
  disabled,
  connectedAccounts,
  inputAriaLabel = 'Webhook signing secret reference',
  selectAriaLabel = 'Pick webhook signing secret',
  placeholder = 'connect:default/webhook_signing_secret',
  onChange,
}: {
  node: StudioNode;
  disabled: boolean;
  connectedAccounts?: readonly ConnectedAccount[] | null;
  inputAriaLabel?: string;
  selectAriaLabel?: string;
  placeholder?: string;
  onChange: (next: StudioNode) => void;
}) {
  const secretOptions = (connectedAccounts ?? []).filter(acc => acc.enabled && acc.credentialRef);
  const updateSecret = (value: string) => {
    const trimmed = value.trim();
    const next: StudioNode = { ...node };
    if (trimmed) next.webhookSecretRef = trimmed;
    else delete next.webhookSecretRef;
    onChange(next);
  };
  return (
    <>
      <label className="studio-field">
        <span className="studio-field-label">Signing secret reference</span>
        <input
          aria-label={inputAriaLabel}
          className="studio-input mono"
          disabled={disabled}
          placeholder={placeholder}
          value={typeof node.webhookSecretRef === 'string' ? node.webhookSecretRef : ''}
          onChange={event => updateSecret(event.target.value)}
        />
        <span className="studio-help">Reference a secret stored in Connect or Console (never paste a raw secret).</span>
      </label>
      {secretOptions.length > 0 && (
        <label className="studio-field">
          <span className="studio-field-label">Pick from connected accounts</span>
          <EditorSelect
            aria-label={selectAriaLabel}
            disabled={disabled}
            value={typeof node.webhookSecretRef === 'string' ? node.webhookSecretRef : ''}
            onValueChange={selected => updateSecret(selected)}
            options={[
              { value: '', label: 'Select account credential' },
              ...secretOptions.map(acc => ({
                value: acc.credentialRef!,
                label: `${acc.displayName} (${acc.credentialRef})`,
              })),
            ]}
          />
        </label>
      )}
    </>
  );
}

export function CodeWasmAndTimeoutFields({
  node,
  isWasmMode,
  disabled,
  onChange,
}: {
  node: StudioNode;
  isWasmMode: boolean;
  disabled: boolean;
  onChange: (next: StudioNode) => void;
}) {
  const wasmSourceKind = typeof node.wasmBase64 === 'string' ? 'wasmBase64' : 'transformSpec';
  const spec = node.transformSpec;
  const specVariant =
    spec === 'Identity'
      ? 'Identity'
      : isRecord(spec) && Object.hasOwn(spec, 'Constant')
        ? 'Constant'
        : isRecord(spec) && Object.hasOwn(spec, 'Wrap')
          ? 'Wrap'
          : isRecord(spec) && Object.hasOwn(spec, 'IntArithmetic')
            ? 'IntArithmetic'
            : 'Identity';
  const wrapKey =
    specVariant === 'Wrap' && isRecord(spec) && isRecord(spec.Wrap) && typeof spec.Wrap.key === 'string'
      ? spec.Wrap.key
      : 'value';
  const arith =
    specVariant === 'IntArithmetic' && isRecord(spec) && isRecord(spec.IntArithmetic)
      ? spec.IntArithmetic
      : { op: 'Add', operand: 1 };
  const [constDraft, setConstDraft] = useState(() =>
    specVariant === 'Constant' && isRecord(spec) ? JSON.stringify(spec.Constant, null, 2) : '{}',
  );
  const [constError, setConstError] = useState('');

  const currentTimeoutMs =
    typeof node.timeoutMs === 'number'
      ? node.timeoutMs
      : isRecord(node.limits) && typeof node.limits.timeoutMs === 'number'
        ? node.limits.timeoutMs
        : undefined;

  return (
    <>
      {isWasmMode && (
        <>
          <label className="studio-field">
            <span className="studio-field-label">WebAssembly source</span>
            <EditorSelect
              aria-label="WebAssembly source"
              disabled={disabled}
              value={wasmSourceKind}
              options={[
                { value: 'transformSpec', label: 'Built-in transform spec' },
                { value: 'wasmBase64', label: 'Base64 WebAssembly module' },
              ]}
              onValueChange={selected => {
                const next: StudioNode = { ...node, language: 'wasm' };
                delete next.code;
                if (selected === 'wasmBase64') {
                  delete next.transformSpec;
                  next.wasmBase64 = typeof node.wasmBase64 === 'string' && node.wasmBase64 ? node.wasmBase64 : 'AGFzbQEAAAA=';
                } else {
                  delete next.wasmBase64;
                  next.transformSpec = node.transformSpec ?? 'Identity';
                }
                onChange(next);
              }}
            />
          </label>

          {wasmSourceKind === 'wasmBase64' ? (
            <label className="studio-field">
              <span className="studio-field-label">WebAssembly module (base64)</span>
              <textarea
                aria-label="WebAssembly module base64"
                className="studio-textarea mono"
                rows={4}
                spellCheck={false}
                disabled={disabled}
                placeholder="AGFzbQEAAAA="
                value={typeof node.wasmBase64 === 'string' ? node.wasmBase64 : ''}
                onChange={event => {
                  const next: StudioNode = { ...node, language: 'wasm', wasmBase64: event.target.value };
                  delete next.code;
                  delete next.transformSpec;
                  onChange(next);
                }}
              />
            </label>
          ) : (
            <>
              <label className="studio-field">
                <span className="studio-field-label">Transform spec</span>
                <EditorSelect
                  aria-label="Transform spec"
                  disabled={disabled}
                  value={specVariant}
                  options={[
                    { value: 'Identity', label: 'Identity (pass through)' },
                    { value: 'Wrap', label: 'Wrap under key' },
                    { value: 'Constant', label: 'Constant JSON value' },
                    { value: 'IntArithmetic', label: 'Integer arithmetic' },
                  ]}
                  onValueChange={selected => {
                    const next: StudioNode = { ...node, language: 'wasm' };
                    delete next.code;
                    delete next.wasmBase64;
                    if (selected === 'Identity') next.transformSpec = 'Identity';
                    else if (selected === 'Wrap') next.transformSpec = { Wrap: { key: 'value' } };
                    else if (selected === 'Constant') {
                      setConstDraft('{}');
                      setConstError('');
                      next.transformSpec = { Constant: {} };
                    } else next.transformSpec = { IntArithmetic: { op: 'Add', operand: 1 } };
                    onChange(next);
                  }}
                />
              </label>

              {specVariant === 'Wrap' && (
                <label className="studio-field">
                  <span className="studio-field-label">Wrapper key</span>
                  <input
                    aria-label="Wrapper key"
                    className="studio-input mono"
                    disabled={disabled}
                    value={wrapKey}
                    onChange={event => onChange({ ...node, transformSpec: { Wrap: { key: event.target.value } } })}
                  />
                </label>
              )}

              {specVariant === 'Constant' && (
                <label className="studio-field">
                  <span className="studio-field-label">Constant JSON</span>
                  <textarea
                    aria-label="Constant JSON"
                    className="studio-textarea mono"
                    rows={3}
                    disabled={disabled}
                    value={constDraft}
                    onChange={event => {
                      const raw = event.target.value;
                      setConstDraft(raw);
                      try {
                        const parsed: unknown = JSON.parse(raw);
                        setConstError('');
                        onChange({ ...node, transformSpec: { Constant: parsed } });
                      } catch {
                        setConstError('Enter valid JSON for the constant value.');
                      }
                    }}
                  />
                  {constError && (
                    <p className="studio-error" role="alert">
                      {constError}
                    </p>
                  )}
                </label>
              )}

              {specVariant === 'IntArithmetic' && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="studio-field">
                    <span className="studio-field-label">Operation</span>
                    <EditorSelect
                      aria-label="Arithmetic operation"
                      disabled={disabled}
                      value={typeof arith.op === 'string' ? arith.op : 'Add'}
                      options={[
                        { value: 'Add', label: 'Add' },
                        { value: 'Sub', label: 'Subtract' },
                        { value: 'Mul', label: 'Multiply' },
                      ]}
                      onValueChange={selected =>
                        onChange({
                          ...node,
                          transformSpec: {
                            IntArithmetic: { op: selected, operand: typeof arith.operand === 'number' ? arith.operand : 1 },
                          },
                        })
                      }
                    />
                  </label>
                  <label className="studio-field">
                    <span className="studio-field-label">Operand</span>
                    <input
                      type="number"
                      aria-label="Arithmetic operand"
                      className="studio-input mono"
                      disabled={disabled}
                      value={typeof arith.operand === 'number' ? arith.operand : 1}
                      onChange={event => {
                        const n = event.target.valueAsNumber;
                        if (Number.isSafeInteger(n)) {
                          onChange({
                            ...node,
                            transformSpec: {
                              IntArithmetic: { op: typeof arith.op === 'string' ? arith.op : 'Add', operand: n },
                            },
                          });
                        }
                      }}
                    />
                  </label>
                </div>
              )}
            </>
          )}
        </>
      )}

      <label className="studio-field">
        <span className="studio-field-label">Timeout (ms)</span>
        <input
          type="number"
          min={100}
          max={30000}
          aria-label="Code timeout in milliseconds"
          className="studio-input mono"
          disabled={disabled}
          placeholder="5000"
          value={currentTimeoutMs ?? ''}
          onChange={event => {
            const raw = event.target.value.trim();
            const next: StudioNode = { ...node };
            if (isRecord(next.limits)) {
              const restLimits = { ...next.limits };
              delete restLimits.timeoutMs;
              if (Object.keys(restLimits).length > 0) next.limits = restLimits;
              else delete next.limits;
            }
            if (!raw) {
              delete next.timeoutMs;
              onChange(next);
              return;
            }
            const parsed = Number(raw);
            if (Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 30000) {
              next.timeoutMs = parsed;
              onChange(next);
            }
          }}
        />
        <span className="studio-help">100 to 30,000 ms (defaults to 5,000 ms).</span>
      </label>
    </>
  );
}

interface CoreNodeFieldsProps {
  node: StudioNode;
  disabled: boolean;
  connectProfileSlug?: string;
  connectTools?: readonly PinnedConnectToolDescriptor[];
  connectedAccounts?: readonly ConnectedAccount[] | null;
  autocompleteSuggestions?: readonly ExpressionSuggestion[];
  onChange: (next: StudioNode) => void;
  exprCtx: ExprContextProps;
}

function updateNodeField(node: StudioNode, key: string, value: unknown, onChange: (next: StudioNode) => void) {
  const next: StudioNode = { ...node };
  if (value === undefined || value === '') delete next[key];
  else next[key] = value;
  onChange(next);
}

function TransformNodeFields({ node, disabled, onChange }: CoreNodeFieldsProps) {
  const mappingSource = isRecord(node.output) ? node.output : isRecord(node.fields) ? node.fields : {};
  const targetKey = !isRecord(node.output) && isRecord(node.fields) ? 'fields' : 'output';
  const externalEntries = entriesFromRecord(mappingSource);
  const externalSig = kvRowsSignature(externalEntries);
  const [rows, setRows] = useState<KvEntry[]>(() => externalEntries);
  const [syncedSig, setSyncedSig] = useState<string>(externalSig);
  if (syncedSig !== externalSig) {
    setSyncedSig(externalSig);
    setRows(externalEntries);
  }

  const commitRows = (nextRows: KvEntry[]) => {
    setRows(nextRows);
    const nextSig = kvRowsSignature(nextRows);
    if (nextSig === externalSig) return;
    const out: Record<string, unknown> = {};
    for (const row of nextRows) {
      const key = row.key.trim();
      if (!key) continue;
      out[key] = row.isExpr ? { $expr: row.value } : row.value;
    }
    setSyncedSig(nextSig);
    onChange({ ...node, [targetKey]: out });
  };

  return (
    <section className="studio-inspector-section" aria-label="Transform mapping">
      <KeyValueRecordEditor
        label="Output fields"
        addLabel="Add field"
        keyPlaceholder="orderTotal"
        valuePlaceholder="trigger.properties.total"
        rows={rows}
        disabled={disabled}
        allowExpr
        onUpdateRows={commitRows}
      />
      <p className="studio-help">Toggle $expr on any value to reference data from earlier steps.</p>
    </section>
  );
}

function RespondToWebhookFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  const externalHeaders = entriesFromRecord(node.headers);
  const externalHeaderSig = kvRowsSignature(externalHeaders);
  const [headerRows, setHeaderRows] = useState<KvEntry[]>(() => externalHeaders);
  const [syncedHeaderSig, setSyncedHeaderSig] = useState<string>(externalHeaderSig);
  if (syncedHeaderSig !== externalHeaderSig) {
    setSyncedHeaderSig(externalHeaderSig);
    setHeaderRows(externalHeaders);
  }

  const commitHeaders = (nextRows: KvEntry[]) => {
    setHeaderRows(nextRows);
    const nextSig = kvRowsSignature(nextRows);
    if (nextSig === externalHeaderSig) return;
    const merged: Record<string, unknown> = {};
    for (const row of nextRows) {
      const name = row.key.trim();
      if (!name) continue;
      merged[name] = row.isExpr ? { $expr: row.value } : row.value;
    }
    const nextNode: StudioNode = { ...node };
    if (Object.keys(merged).length > 0) nextNode.headers = merged;
    else delete nextNode.headers;
    setSyncedHeaderSig(nextSig);
    onChange(nextNode);
  };

  return (
    <section className="studio-inspector-section" aria-label="Webhook reply settings">
      <label className="studio-field">
        <span className="studio-field-label">HTTP status code</span>
        <input
          type="number"
          min={200}
          max={599}
          aria-label="Webhook response status"
          className="studio-input mono"
          disabled={disabled}
          value={typeof node.status === 'number' ? node.status : 200}
          onChange={event => {
            const n = event.target.valueAsNumber;
            if (Number.isInteger(n) && n >= 200 && n <= 599) updateNodeField(node, 'status', n, onChange);
          }}
        />
      </label>
      <BodyEditor
        label="Response body"
        value={node.body}
        disabled={disabled}
        exprCtx={exprCtx}
        onChange={nextBody => {
          const nextNode: StudioNode = { ...node };
          if (nextBody === undefined) delete nextNode.body;
          else nextNode.body = nextBody;
          onChange(nextNode);
        }}
      />
      <KeyValueRecordEditor
        label="Response headers"
        addLabel="Add header"
        keyPlaceholder="Content-Type"
        valuePlaceholder="application/json"
        rows={headerRows}
        disabled={disabled}
        allowExpr
        onUpdateRows={commitHeaders}
      />
    </section>
  );
}

function ParallelNodeFields({ node, disabled, onChange }: CoreNodeFieldsProps) {
  const branches = Array.isArray(node.branches)
    ? node.branches.map((entry, idx) =>
        typeof entry === 'string'
          ? entry
          : isRecord(entry) && typeof entry.name === 'string'
            ? entry.name
            : `branch_${idx + 1}`,
      )
    : ['branch_a', 'branch_b'];

  const commitBranches = (nextBranches: string[]) => onChange({ ...node, branches: nextBranches });

  return (
    <section className="studio-inspector-section" aria-label="Parallel branches">
      <div className="studio-field">
        <div className="studio-field-heading">
          <span className="studio-field-label">Branches</span>
          <button
            type="button"
            className="studio-button"
            disabled={disabled}
            onClick={() => {
              let n = branches.length + 1;
              while (branches.includes(`branch_${n}`)) n += 1;
              commitBranches([...branches, `branch_${n}`]);
            }}
          >
            <span>Add branch</span>
          </button>
        </div>
        <div className="studio-kv-list">
          {branches.map((name, index) => (
            <div key={index} className="flex gap-2 items-center">
              <input
                aria-label={`Branch ${index + 1} name`}
                className="studio-input mono"
                disabled={disabled}
                value={name}
                onChange={event =>
                  commitBranches(branches.map((entry, at) => (at === index ? event.target.value : entry)))
                }
              />
              <button
                type="button"
                className="studio-button"
                disabled={disabled || branches.length <= 2}
                aria-label={`Remove branch ${name}`}
                onClick={() => commitBranches(branches.filter((_, at) => at !== index))}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        <span className="studio-help">Every branch must lead into the same merge step.</span>
      </div>
    </section>
  );
}

function StopAndErrorNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  const msgExpr = exprOf(node.message);
  return (
    <section className="studio-inspector-section" aria-label="Stop and error settings">
      <label className="studio-field">
        <span className="studio-field-label">Error message</span>
        {msgExpr !== undefined ? (
          <ExpressionEditor
            label="Error message"
            value={msgExpr}
            disabled={disabled}
            paths={exprCtx.expressionPaths}
            allowedIds={exprCtx.allowedIds}
            previewContext={exprCtx.previewContext}
            wasmKernel={exprCtx.wasmKernel}
            onChange={nextExpr => updateNodeField(node, 'message', { $expr: nextExpr }, onChange)}
          />
        ) : (
          <input
            aria-label="Error message"
            className="studio-input"
            disabled={disabled}
            placeholder="Order cannot be fulfilled"
            value={typeof node.message === 'string' ? node.message : ''}
            onChange={event => updateNodeField(node, 'message', event.target.value, onChange)}
          />
        )}
      </label>
      <label className="studio-field">
        <span className="studio-field-label">Error code</span>
        <input
          aria-label="Error code"
          className="studio-input mono"
          disabled={disabled}
          placeholder="STOP_AND_ERROR"
          value={typeof node.code === 'string' ? node.code : ''}
          onChange={event => updateNodeField(node, 'code', event.target.value, onChange)}
        />
      </label>
    </section>
  );
}

function SplitOutNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  const includeFields = Array.isArray(node.includeParentFields)
    ? node.includeParentFields.filter((item): item is string => typeof item === 'string')
    : [];
  const [parentDraft, setParentDraft] = useState(includeFields.join(', '));
  const [syncedParent, setSyncedParent] = useState<unknown>(node.includeParentFields);
  if (syncedParent !== node.includeParentFields) {
    setSyncedParent(node.includeParentFields);
    setParentDraft(includeFields.join(', '));
  }

  return (
    <section className="studio-inspector-section" aria-label="Split out settings">
      <ExpressionEditor
        label="Source object"
        value={exprOf(node.input ?? node.source) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, 'input', { $expr: nextExpr }, onChange)}
      />
      <label className="studio-field">
        <span className="studio-field-label">Array field path</span>
        <input
          aria-label="Split out path"
          className="studio-input mono"
          disabled={disabled}
          placeholder="line_items"
          value={typeof node.path === 'string' ? node.path : ''}
          onChange={event => updateNodeField(node, 'path', event.target.value, onChange)}
        />
      </label>
      <label className="studio-field">
        <span className="studio-field-label">Include parent fields</span>
        <input
          aria-label="Include parent fields"
          className="studio-input mono"
          disabled={disabled}
          placeholder="order_id, currency"
          value={parentDraft}
          onChange={event => setParentDraft(event.target.value)}
          onBlur={event => {
            const parsed = event.target.value
              .split(',')
              .map(part => part.trim())
              .filter(Boolean);
            setSyncedParent(parsed.length > 0 ? parsed : undefined);
            updateNodeField(node, 'includeParentFields', parsed.length > 0 ? parsed : undefined, onChange);
          }}
        />
        <span className="studio-help">Comma-separated parent paths to copy onto every item.</span>
      </label>
    </section>
  );
}

type SimpleAggregateOp = 'count' | 'sum' | 'min' | 'max' | 'collect';
type AggregateOp = SimpleAggregateOp | 'group_by';

const AGGREGATE_OPS: ReadonlyArray<{ readonly value: AggregateOp; readonly label: string }> = [
  { value: 'count', label: 'Count' },
  { value: 'sum', label: 'Sum' },
  { value: 'min', label: 'Minimum' },
  { value: 'max', label: 'Maximum' },
  { value: 'collect', label: 'Collect values' },
  { value: 'group_by', label: 'Group by field' },
];

const SUB_AGGREGATE_OPS: ReadonlyArray<{ readonly value: SimpleAggregateOp; readonly label: string }> = [
  { value: 'count', label: 'Count' },
  { value: 'sum', label: 'Sum' },
  { value: 'min', label: 'Minimum' },
  { value: 'max', label: 'Maximum' },
  { value: 'collect', label: 'Collect values' },
];

const FORBIDDEN_AGG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface EditableSubAggregation {
  readonly id: string;
  readonly name: string;
  readonly op: SimpleAggregateOp;
  readonly field: string;
  readonly skipNulls: boolean;
}

function normalizeAggregateOp(raw: unknown): AggregateOp {
  return raw === 'sum' || raw === 'min' || raw === 'max' || raw === 'collect' || raw === 'group_by' ? raw : 'count';
}

function normalizeSimpleAggregateOp(raw: unknown): SimpleAggregateOp {
  return raw === 'sum' || raw === 'min' || raw === 'max' || raw === 'collect' ? raw : 'count';
}

function splitSubAggregations(raw: unknown): {
  readonly rows: EditableSubAggregation[];
  readonly preservedNested: Record<string, unknown>;
} {
  if (!isRecord(raw)) return { rows: [], preservedNested: {} };
  const rows: EditableSubAggregation[] = [];
  const preservedNested: Record<string, unknown> = {};
  let index = 0;
  for (const [name, entry] of Object.entries(raw)) {
    if (FORBIDDEN_AGG_KEYS.has(name) || !isRecord(entry)) continue;
    if (entry.op === 'group_by') {
      preservedNested[name] = entry;
      continue;
    }
    const op = normalizeSimpleAggregateOp(entry.op);
    rows.push({
      id: `agg_${++index}`,
      name,
      op,
      field: typeof entry.field === 'string' ? entry.field : '',
      skipNulls: op === 'collect' && entry.skipNulls === true,
    });
  }
  return { rows, preservedNested };
}

function subAggSignature(rows: readonly EditableSubAggregation[]): string {
  return JSON.stringify(
    rows
      .filter(row => {
        const key = row.name.trim();
        return key.length > 0 && !FORBIDDEN_AGG_KEYS.has(key);
      })
      .map(row => [row.name.trim(), row.op, row.field.trim(), row.op === 'collect' ? row.skipNulls : false]),
  );
}

function AggregateNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  const usesNestedSpec = isRecord(node.spec);
  const spec: Record<string, unknown> = usesNestedSpec ? (node.spec as Record<string, unknown>) : node;
  const op = normalizeAggregateOp(spec.op);
  const legacyGroupBy = spec.groupBy !== undefined ? spec.groupBy : node.groupBy;
  const hasLegacyGroupBy = legacyGroupBy !== undefined;

  const { rows: externalAggRows, preservedNested } = splitSubAggregations(spec.aggregations);
  const externalAggSig = subAggSignature(externalAggRows);
  const [aggRows, setAggRows] = useState<EditableSubAggregation[]>(() => externalAggRows);
  const [syncedAggSig, setSyncedAggSig] = useState<string>(externalAggSig);
  const [aggSeq, setAggSeq] = useState(100);
  if (syncedAggSig !== externalAggSig) {
    setSyncedAggSig(externalAggSig);
    setAggRows(externalAggRows);
  }

  const commitSpec = (
    nextOp: AggregateOp,
    overrides: {
      field?: string;
      skipNulls?: boolean;
      aggregations?: Record<string, unknown> | null;
      clearLegacyGroupBy?: boolean;
    } = {},
  ) => {
    const nextSpecFields: Record<string, unknown> = usesNestedSpec ? { ...spec } : {};
    nextSpecFields.op = nextOp;

    const fieldValue = overrides.field !== undefined ? overrides.field : typeof spec.field === 'string' ? spec.field : '';
    if (fieldValue) nextSpecFields.field = fieldValue;
    else delete nextSpecFields.field;

    if (nextOp === 'collect') {
      const skip = overrides.skipNulls !== undefined ? overrides.skipNulls : spec.skipNulls === true;
      if (skip) nextSpecFields.skipNulls = true;
      else delete nextSpecFields.skipNulls;
    } else {
      delete nextSpecFields.skipNulls;
    }

    if (nextOp === 'group_by') {
      const nextAggs =
        overrides.aggregations === null
          ? undefined
          : overrides.aggregations !== undefined
            ? overrides.aggregations
            : isRecord(spec.aggregations)
              ? spec.aggregations
              : undefined;
      if (nextAggs && Object.keys(nextAggs).length > 0) nextSpecFields.aggregations = nextAggs;
      else delete nextSpecFields.aggregations;
    } else {
      delete nextSpecFields.aggregations;
    }

    if (overrides.clearLegacyGroupBy) {
      delete nextSpecFields.groupBy;
    }

    if (usesNestedSpec) {
      const nextNode: StudioNode = { ...node, spec: nextSpecFields };
      if (overrides.clearLegacyGroupBy) delete nextNode.groupBy;
      onChange(nextNode);
    } else {
      const nextNode: StudioNode = { ...node };
      delete nextNode.op;
      delete nextNode.field;
      delete nextNode.skipNulls;
      delete nextNode.aggregations;
      if (overrides.clearLegacyGroupBy) delete nextNode.groupBy;
      Object.assign(nextNode, nextSpecFields);
      onChange(nextNode);
    }
  };

  const commitAggRows = (nextRows: EditableSubAggregation[]) => {
    setAggRows(nextRows);
    const nextSig = subAggSignature(nextRows);
    if (nextSig === externalAggSig) return;
    const merged: Record<string, unknown> = { ...preservedNested };
    for (const row of nextRows) {
      const key = row.name.trim();
      if (!key || FORBIDDEN_AGG_KEYS.has(key) || Object.hasOwn(preservedNested, key)) continue;
      const entry: Record<string, unknown> = { op: row.op };
      const targetField = row.field.trim();
      if (targetField) entry.field = targetField;
      if (row.op === 'collect' && row.skipNulls) entry.skipNulls = true;
      merged[key] = entry;
    }
    setSyncedAggSig(nextSig);
    commitSpec('group_by', { aggregations: Object.keys(merged).length > 0 ? merged : null });
  };

  const addSubAggregation = () => {
    const existingNames = new Set([
      ...aggRows.map(row => row.name.trim()),
      ...Object.keys(preservedNested),
    ]);
    let n = aggRows.length + 1;
    while (existingNames.has(`metric_${n}`)) n += 1;
    const id = `agg_new_${aggSeq + 1}`;
    setAggSeq(value => value + 1);
    commitAggRows([...aggRows, { id, name: `metric_${n}`, op: 'count', field: '', skipNulls: false }]);
  };

  const convertLegacyGroupBy = () => {
    const groupField = typeof legacyGroupBy === 'string' ? legacyGroupBy.trim() : '';
    if (!groupField) {
      commitSpec(op, { clearLegacyGroupBy: true });
      return;
    }
    if (op === 'group_by') {
      commitSpec('group_by', {
        field: (typeof spec.field === 'string' && spec.field.trim()) || groupField,
        clearLegacyGroupBy: true,
      });
      return;
    }
    const childSpec: Record<string, unknown> = { op };
    if (typeof spec.field === 'string' && spec.field.trim()) childSpec.field = spec.field.trim();
    if (op === 'collect' && spec.skipNulls === true) childSpec.skipNulls = true;
    commitSpec('group_by', {
      field: groupField,
      aggregations: { [op]: childSpec },
      clearLegacyGroupBy: true,
    });
  };

  const nestedGroupNames = Object.keys(preservedNested);

  return (
    <section className="studio-inspector-section" aria-label="Aggregate settings">
      <ExpressionEditor
        label="Items list"
        value={exprOf(node.input ?? node.items) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, 'input', { $expr: nextExpr }, onChange)}
      />
      <label className="studio-field">
        <span className="studio-field-label">Operation</span>
        <EditorSelect
          aria-label="Aggregate operation"
          disabled={disabled}
          value={op}
          options={AGGREGATE_OPS}
          onValueChange={selected => commitSpec(normalizeAggregateOp(selected))}
        />
      </label>
      <label className="studio-field">
        <span className="studio-field-label">{op === 'group_by' ? 'Group by field' : 'Field'}</span>
        <input
          aria-label="Aggregate field"
          className="studio-input mono"
          disabled={disabled}
          placeholder={op === 'group_by' ? 'currency' : 'amount_cents'}
          value={typeof spec.field === 'string' ? spec.field : ''}
          onChange={event => commitSpec(op, { field: event.target.value })}
        />
        <span className="studio-help">
          {op === 'group_by'
            ? 'Required field path to group items by.'
            : 'Optional dot path (leave blank to aggregate each item directly).'}
        </span>
      </label>
      {op === 'collect' && (
        <label className="studio-checkbox-row">
          <Checkbox
            disabled={disabled}
            checked={spec.skipNulls === true}
            onCheckedChange={checked => commitSpec('collect', { skipNulls: checked === true })}
          />
          <span>Skip null values</span>
        </label>
      )}
      {op === 'group_by' && (
        <div className="studio-field">
          <div className="studio-field-heading">
            <span className="studio-field-label">Group aggregations</span>
            <button type="button" className="studio-button" disabled={disabled} onClick={addSubAggregation}>
              <span>Add aggregation</span>
            </button>
          </div>
          {aggRows.length > 0 ? (
            <div className="studio-kv-list">
              {aggRows.map(row => (
                <div key={row.id} className="grid gap-2 rounded border border-ds-line p-2">
                  <div className="studio-kv-row">
                    <input
                      aria-label="Group aggregation name"
                      className="studio-input mono"
                      disabled={disabled}
                      placeholder="total"
                      value={row.name}
                      onChange={event =>
                        commitAggRows(aggRows.map(item => (item.id === row.id ? { ...item, name: event.target.value } : item)))
                      }
                    />
                    <EditorSelect
                      aria-label="Group aggregation operation"
                      disabled={disabled}
                      value={row.op}
                      options={SUB_AGGREGATE_OPS}
                      onValueChange={selected => {
                        const nextSubOp = normalizeSimpleAggregateOp(selected);
                        commitAggRows(
                          aggRows.map(item =>
                            item.id === row.id
                              ? { ...item, op: nextSubOp, skipNulls: nextSubOp === 'collect' ? item.skipNulls : false }
                              : item,
                          ),
                        );
                      }}
                    />
                    <button
                      type="button"
                      className="studio-button"
                      disabled={disabled}
                      aria-label={`Remove aggregation ${row.name || row.id}`}
                      onClick={() => commitAggRows(aggRows.filter(item => item.id !== row.id))}
                    >
                      Remove
                    </button>
                  </div>
                  <input
                    aria-label="Group aggregation field"
                    className="studio-input mono"
                    disabled={disabled}
                    placeholder="Optional field path (e.g. amount_cents)"
                    value={row.field}
                    onChange={event =>
                      commitAggRows(aggRows.map(item => (item.id === row.id ? { ...item, field: event.target.value } : item)))
                    }
                  />
                  {row.op === 'collect' && (
                    <label className="studio-checkbox-row">
                      <Checkbox
                        disabled={disabled}
                        checked={row.skipNulls}
                        onCheckedChange={checked =>
                          commitAggRows(
                            aggRows.map(item => (item.id === row.id ? { ...item, skipNulls: checked === true } : item)),
                          )
                        }
                      />
                      <span>Skip null values</span>
                    </label>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <span className="studio-help">Optional. Without aggregations, each group returns its array of items.</span>
          )}
          {nestedGroupNames.length > 0 && (
            <p className="studio-help" role="note">
              Nested group aggregations ({nestedGroupNames.join(', ')}) are preserved and can be edited in JSON.
            </p>
          )}
        </div>
      )}
      {hasLegacyGroupBy && (
        <div className="studio-meta-block" role="note">
          <p className="studio-help">
            Custom <code>groupBy</code> in JSON is ignored by the worker. Use Operation “Group by field” with Field and Group aggregations instead.
          </p>
          {!disabled && (
            <div className="studio-toolbar-group mt-2">
              {typeof legacyGroupBy === 'string' && legacyGroupBy.trim() && (
                <button type="button" className="studio-button" onClick={convertLegacyGroupBy}>
                  Convert to Group by
                </button>
              )}
              <button
                type="button"
                className="studio-button"
                onClick={() => commitSpec(op, { clearLegacyGroupBy: true })}
              >
                Remove groupBy
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function SortNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  const keys: Array<{ field: string; direction: 'asc' | 'desc' }> = Array.isArray(node.keys)
    ? node.keys
        .filter(isRecord)
        .map(entry => ({
          field: typeof entry.field === 'string' ? entry.field : typeof entry.by === 'string' ? entry.by : '',
          direction: entry.direction === 'desc' || entry.order === 'desc' ? 'desc' : 'asc',
        }))
    : typeof node.field === 'string' || typeof node.by === 'string'
      ? [{ field: String(node.field ?? node.by ?? ''), direction: node.direction === 'desc' ? 'desc' : 'asc' }]
      : [{ field: '', direction: 'asc' }];

  const commitKeys = (nextKeys: Array<{ field: string; direction: 'asc' | 'desc' }>) => {
    const nextNode: StudioNode = { ...node, keys: nextKeys };
    delete nextNode.field;
    delete nextNode.by;
    delete nextNode.direction;
    onChange(nextNode);
  };

  return (
    <section className="studio-inspector-section" aria-label="Sort settings">
      <ExpressionEditor
        label="Items list"
        value={exprOf(node.input ?? node.items) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, 'input', { $expr: nextExpr }, onChange)}
      />
      <div className="studio-field">
        <div className="studio-field-heading">
          <span className="studio-field-label">Sort keys</span>
          <button
            type="button"
            className="studio-button"
            disabled={disabled}
            onClick={() => commitKeys([...keys, { field: '', direction: 'asc' }])}
          >
            <span>Add key</span>
          </button>
        </div>
        <div className="studio-kv-list">
          {keys.map((entry, index) => (
            <div key={index} className="studio-kv-row">
              <input
                aria-label={`Sort field ${index + 1}`}
                className="studio-input mono"
                disabled={disabled}
                placeholder="created_at"
                value={entry.field}
                onChange={event =>
                  commitKeys(keys.map((item, at) => (at === index ? { ...item, field: event.target.value } : item)))
                }
              />
              <EditorSelect
                aria-label={`Sort direction ${index + 1}`}
                disabled={disabled}
                value={entry.direction}
                options={[
                  { value: 'asc', label: 'Ascending' },
                  { value: 'desc', label: 'Descending' },
                ]}
                onValueChange={selected =>
                  commitKeys(
                    keys.map((item, at) =>
                      at === index ? { ...item, direction: selected === 'desc' ? 'desc' : 'asc' } : item,
                    ),
                  )
                }
              />
              <button
                type="button"
                className="studio-button"
                disabled={disabled || keys.length <= 1}
                aria-label={`Remove sort key ${index + 1}`}
                onClick={() => commitKeys(keys.filter((_, at) => at !== index))}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function LimitNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  return (
    <section className="studio-inspector-section" aria-label="Limit settings">
      <ExpressionEditor
        label="Items list"
        value={exprOf(node.input ?? node.items) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, 'input', { $expr: nextExpr }, onChange)}
      />
      <div className="grid grid-cols-2 gap-2">
        <label className="studio-field">
          <span className="studio-field-label">Maximum items</span>
          <input
            type="number"
            min={0}
            aria-label="Maximum items"
            className="studio-input mono"
            disabled={disabled}
            value={typeof node.limit === 'number' ? node.limit : ''}
            onChange={event => {
              const raw = event.target.value.trim();
              if (!raw) {
                updateNodeField(node, 'limit', undefined, onChange);
                return;
              }
              const n = Number(raw);
              if (Number.isSafeInteger(n) && n >= 0) updateNodeField(node, 'limit', n, onChange);
            }}
          />
        </label>
        <label className="studio-field">
          <span className="studio-field-label">Skip first (offset)</span>
          <input
            type="number"
            min={0}
            aria-label="Offset"
            className="studio-input mono"
            disabled={disabled}
            placeholder="0"
            value={typeof node.offset === 'number' ? node.offset : ''}
            onChange={event => {
              const raw = event.target.value.trim();
              if (!raw) {
                updateNodeField(node, 'offset', undefined, onChange);
                return;
              }
              const n = Number(raw);
              if (Number.isSafeInteger(n) && n >= 0) updateNodeField(node, 'offset', n, onChange);
            }}
          />
        </label>
      </div>
    </section>
  );
}

function DedupeNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  return (
    <section className="studio-inspector-section" aria-label="Deduplicate settings">
      <ExpressionEditor
        label="Items list"
        value={exprOf(node.input ?? node.items) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, 'input', { $expr: nextExpr }, onChange)}
      />
      <label className="studio-field">
        <span className="studio-field-label">Duplicate field</span>
        <input
          aria-label="Duplicate field"
          className="studio-input mono"
          disabled={disabled}
          placeholder="id"
          value={typeof node.field === 'string' ? node.field : ''}
          onChange={event => updateNodeField(node, 'field', event.target.value, onChange)}
        />
        <span className="studio-help">Plain dot path without hyphens, such as id or customer.email.</span>
      </label>
      <label className="studio-field">
        <span className="studio-field-label">Scope key (optional)</span>
        <input
          aria-label="Dedupe scope key"
          className="studio-input mono"
          disabled={disabled}
          placeholder="daily-order-sync"
          value={typeof node.scopeKey === 'string' ? node.scopeKey : ''}
          onChange={event => updateNodeField(node, 'scopeKey', event.target.value.trim() || undefined, onChange)}
        />
        <span className="studio-help">Remembers seen items across separate runs under this scope.</span>
      </label>
    </section>
  );
}

function CompareDatasetsNodeFields({ node, disabled, onChange, exprCtx }: CoreNodeFieldsProps) {
  const leftKey = node.a !== undefined ? 'a' : 'left';
  const rightKey = node.b !== undefined ? 'b' : 'right';
  return (
    <section className="studio-inspector-section" aria-label="Compare datasets settings">
      <ExpressionEditor
        label="Left dataset"
        value={exprOf(node.a ?? node.left) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, leftKey, { $expr: nextExpr }, onChange)}
      />
      <ExpressionEditor
        label="Right dataset"
        value={exprOf(node.b ?? node.right) ?? ''}
        disabled={disabled}
        paths={exprCtx.expressionPaths}
        allowedIds={exprCtx.allowedIds}
        previewContext={exprCtx.previewContext}
        wasmKernel={exprCtx.wasmKernel}
        onChange={nextExpr => updateNodeField(node, rightKey, { $expr: nextExpr }, onChange)}
      />
      <label className="studio-field">
        <span className="studio-field-label">Match by key field</span>
        <input
          aria-label="Compare key field"
          className="studio-input mono"
          disabled={disabled}
          placeholder="id"
          value={typeof node.keyField === 'string' ? node.keyField : ''}
          onChange={event => updateNodeField(node, 'keyField', event.target.value, onChange)}
        />
      </label>
    </section>
  );
}

function AgentNodeFields({
  node,
  disabled,
  connectProfileSlug,
  connectTools = [],
  connectedAccounts,
  autocompleteSuggestions = [],
  onChange,
}: CoreNodeFieldsProps) {
  const isLoop = node.type === 'agent_loop';
  const allowedTools = Array.isArray(node.allowedTools)
    ? node.allowedTools.filter((item): item is string => typeof item === 'string')
    : [];
  const [toolInput, setToolInput] = useState('');
  const [toolFilter, setToolFilter] = useState('');
  const llm = isRecord(node.llm) ? node.llm : null;
  const governedExecution = isStudioGovernedAgentNode(node);
  const timeoutMin = isLoop ? AGENT_LOOP_EXECUTION_LIMITS.minTimeoutMs : AGENT_EXECUTION_LIMITS.minTimeoutMs;
  const timeoutMax = isLoop ? AGENT_LOOP_EXECUTION_LIMITS.maxTimeoutMs : AGENT_EXECUTION_LIMITS.maxTimeoutMs;
  const profileSlug = connectProfileSlug?.trim() || 'default';
  const secretOptions = (connectedAccounts ?? []).filter(acc => acc.enabled && acc.credentialRef);

  const updateLlm = (patch: Record<string, unknown> | null) => {
    if (patch === null) {
      const next: StudioNode = { ...node };
      delete next.llm;
      onChange(next);
      return;
    }
    const nextLlm: Record<string, unknown> = { ...(llm ?? {}), ...patch };
    for (const [k, v] of Object.entries(nextLlm)) {
      if (v === undefined || v === '') delete nextLlm[k];
    }
    if (nextLlm.provider !== 'gateway') delete nextLlm.endpointUrl;
    onChange({ ...node, llm: nextLlm });
  };

  const addTool = (name: string) => {
    const cleaned = name.trim();
    if (!cleaned || allowedTools.includes(cleaned)) return;
    onChange({ ...node, allowedTools: [...allowedTools, cleaned] });
    setToolInput('');
  };

  const removeTool = (name: string) => {
    onChange({ ...node, allowedTools: allowedTools.filter(item => item !== name) });
  };

  const availableChoices = connectTools
    .map(tool => tool.name)
    .filter(name => !allowedTools.includes(name));
  const normalizedFilter = toolFilter.trim().toLowerCase();
  const filteredChoices = normalizedFilter
    ? availableChoices.filter(name => name.toLowerCase().includes(normalizedFilter))
    : availableChoices;

  return (
    <section className="studio-inspector-section" aria-label="Agent settings">
      <TemplateExpressionField
        fieldKey={`${node.id}:instructions`}
        label="Instructions"
        ariaLabel="Agent instructions"
        value={node.instructions}
        suggestions={autocompleteSuggestions}
        multiline
        rows={4}
        disabled={disabled}
        placeholder="Summarize the incoming event and choose the right read-only lookup."
        exprPlaceholder='concat("Triage order ", trigger.order_number)'
        dataAttribute="llm-instructions"
        onChange={nextVal => updateNodeField(node, 'instructions', nextVal, onChange)}
      />

      <div className="studio-field">
        <span className="studio-field-label">Allowed tools ({allowedTools.length})</span>
        <div className="studio-chip-row">
          {allowedTools.map(tool => (
            <span key={tool} className="studio-data-pill mono">
              {tool}
              {!disabled && (
                <button
                  type="button"
                  className="ml-1"
                  aria-label={`Remove tool ${tool}`}
                  onClick={() => removeTool(tool)}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
        {availableChoices.length > 0 && (
          <div className="grid gap-2">
            <input
              aria-label="Filter discovered tools"
              className="studio-input mono"
              disabled={disabled}
              placeholder={`Filter ${availableChoices.length} catalog tools...`}
              value={toolFilter}
              onChange={event => setToolFilter(event.target.value)}
            />
            <EditorSelect
              aria-label="Add discovered tool"
              disabled={disabled}
              value=""
              onValueChange={selected => {
                if (selected) {
                  addTool(selected);
                  setToolFilter('');
                }
              }}
              options={[
                {
                  value: '',
                  label: normalizedFilter
                    ? filteredChoices.length > 0
                      ? `Add a matching tool (${filteredChoices.length} of ${availableChoices.length})`
                      : 'No matching tools'
                    : `Add a tool from catalog (${availableChoices.length})`,
                },
                ...filteredChoices.map(name => ({ value: name, label: name })),
              ]}
            />
          </div>
        )}
        <div className="flex gap-2">
          <input
            aria-label="Custom tool name"
            className="studio-input mono"
            disabled={disabled}
            placeholder="commerce_get_order"
            value={toolInput}
            onChange={event => setToolInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addTool(toolInput);
              }
            }}
          />
          <button type="button" className="studio-button" disabled={disabled || !toolInput.trim()} onClick={() => addTool(toolInput)}>
            Add
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {isLoop ? (
          <>
            <label className="studio-field">
              <span className="studio-field-label">Max turns</span>
              <input
                type="number"
                min={AGENT_LOOP_EXECUTION_LIMITS.minTurns}
                max={AGENT_LOOP_EXECUTION_LIMITS.maxTurns}
                aria-label="Max turns"
                className="studio-input mono"
                disabled={disabled}
                value={typeof node.maxTurns === 'number' ? node.maxTurns : 4}
                onChange={event => {
                  const n = event.target.valueAsNumber;
                  if (
                    Number.isSafeInteger(n) &&
                    n >= AGENT_LOOP_EXECUTION_LIMITS.minTurns &&
                    n <= AGENT_LOOP_EXECUTION_LIMITS.maxTurns
                  ) {
                    updateNodeField(node, 'maxTurns', n, onChange);
                  }
                }}
              />
            </label>
            <label className="studio-field">
              <span className="studio-field-label">Max tokens</span>
              <input
                type="number"
                min={AGENT_LOOP_EXECUTION_LIMITS.minTokens}
                max={AGENT_LOOP_EXECUTION_LIMITS.maxTokens}
                aria-label="Max tokens"
                className="studio-input mono"
                disabled={disabled}
                value={typeof node.maxTokens === 'number' ? node.maxTokens : 4096}
                onChange={event => {
                  const n = event.target.valueAsNumber;
                  if (
                    Number.isSafeInteger(n) &&
                    n >= AGENT_LOOP_EXECUTION_LIMITS.minTokens &&
                    n <= AGENT_LOOP_EXECUTION_LIMITS.maxTokens
                  ) {
                    updateNodeField(node, 'maxTokens', n, onChange);
                  }
                }}
              />
            </label>
          </>
        ) : (
          <label className="studio-field">
            <span className="studio-field-label">Max steps</span>
            <input
              type="number"
              min={AGENT_EXECUTION_LIMITS.minSteps}
              max={AGENT_EXECUTION_LIMITS.maxSteps}
              aria-label="Max steps"
              className="studio-input mono"
              disabled={disabled}
              value={typeof node.maxSteps === 'number' ? node.maxSteps : 6}
              onChange={event => {
                const n = event.target.valueAsNumber;
                if (
                  Number.isSafeInteger(n) &&
                  n >= AGENT_EXECUTION_LIMITS.minSteps &&
                  n <= AGENT_EXECUTION_LIMITS.maxSteps
                ) {
                  updateNodeField(node, 'maxSteps', n, onChange);
                }
              }}
            />
          </label>
        )}
        <label className="studio-field">
          <span className="studio-field-label">Timeout (ms)</span>
          <input
            type="number"
            min={timeoutMin}
            max={timeoutMax}
            aria-label="Agent timeout in milliseconds"
            className="studio-input mono"
            disabled={disabled}
            value={typeof node.timeoutMs === 'number' ? node.timeoutMs : 30000}
            onChange={event => {
              const n = event.target.valueAsNumber;
              if (Number.isSafeInteger(n) && n >= timeoutMin && n <= timeoutMax) {
                updateNodeField(node, 'timeoutMs', n, onChange);
              }
            }}
          />
        </label>
      </div>

      <Disclosure summary="Model and provider (LLM)" open={Boolean(llm)}>
        <label className="studio-checkbox-row">
          <Checkbox
            disabled={disabled || governedExecution}
            checked={Boolean(llm)}
            onCheckedChange={checked => {
              if (governedExecution) return;
              if (checked === true) {
                updateLlm({
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-20250514',
                  credentialRef: `connect:${profileSlug}/anthropic_api_key`,
                });
              } else {
                updateLlm(null);
              }
            }}
          />
          <span>Configure LLM directly on this step</span>
        </label>

        {governedExecution && !llm && (
          <p className="studio-help mt-2">
            Governed agent writes execute through the governed agent worker rather than direct native LLM dispatch.
          </p>
        )}

        {governedExecution && llm && (
          <div className="studio-error mt-2 flex flex-col gap-2" role="alert">
            <p>
              Direct native LLM dispatch cannot be combined with governed writes, warrants, or non-read-only side effects. Remove the direct LLM configuration so this step executes through the governed agent worker.
            </p>
            {!disabled && (
              <div>
                <button
                  type="button"
                  className="studio-button"
                  onClick={() => updateLlm(null)}
                >
                  Remove direct LLM configuration
                </button>
              </div>
            )}
          </div>
        )}

        {llm && (
          <div className="grid gap-3 mt-2">
            <label className="studio-field">
              <span className="studio-field-label">Provider</span>
              <EditorSelect
                aria-label="LLM provider"
                disabled={disabled}
                value={typeof llm.provider === 'string' ? llm.provider : 'anthropic'}
                options={LLM_PROVIDERS.map(provider => ({ value: provider, label: provider }))}
                onValueChange={selected => updateLlm({ provider: selected })}
              />
            </label>

            <label className="studio-field">
              <span className="studio-field-label">Model</span>
              <input
                aria-label="LLM model"
                className="studio-input mono"
                disabled={disabled}
                placeholder="claude-sonnet-4-20250514"
                value={typeof llm.model === 'string' ? llm.model : ''}
                onChange={event => updateLlm({ model: event.target.value })}
              />
            </label>

            <label className="studio-field">
              <span className="studio-field-label">Credential reference</span>
              <input
                aria-label="LLM credential reference"
                className="studio-input mono"
                disabled={disabled}
                placeholder={`connect:${profileSlug}/anthropic_api_key`}
                value={typeof llm.credentialRef === 'string' ? llm.credentialRef : ''}
                onChange={event => updateLlm({ credentialRef: event.target.value })}
              />
              <span className="studio-help">Format: connect:{profileSlug}/&lt;key&gt;. Raw API keys are blocked.</span>
            </label>

            {secretOptions.length > 0 && (
              <EditorSelect
                aria-label="Pick LLM credential"
                disabled={disabled}
                value={typeof llm.credentialRef === 'string' ? llm.credentialRef : ''}
                onValueChange={selected => {
                  if (selected) updateLlm({ credentialRef: selected });
                }}
                options={[
                  { value: '', label: 'Use a connected account credential' },
                  ...secretOptions.map(acc => ({
                    value: acc.credentialRef!,
                    label: `${acc.displayName} (${acc.credentialRef})`,
                  })),
                ]}
              />
            )}

            {llm.provider === 'gateway' && (
              <label className="studio-field">
                <span className="studio-field-label">Gateway endpoint URL</span>
                <input
                  aria-label="LLM gateway URL"
                  className="studio-input mono"
                  disabled={disabled}
                  placeholder="https://gateway.example.com/v1"
                  value={typeof llm.endpointUrl === 'string' ? llm.endpointUrl : ''}
                  onChange={event => updateLlm({ endpointUrl: event.target.value })}
                />
              </label>
            )}
          </div>
        )}
      </Disclosure>
    </section>
  );
}

const LLM_MAX_TIMEOUT_MS = 120_000;

interface LlmNodeValues {
  readonly provider: string;
  readonly model: string;
  readonly system: unknown;
  readonly instructions: unknown;
  readonly credentialRef: string;
  readonly endpointUrl: string;
  readonly maxTokens: number | undefined;
  readonly temperature: number | undefined;
  readonly maxCostUsd: number | undefined;
  readonly timeoutMs: number | undefined;
  readonly outputSchema: unknown;
}

function readExprOrString(value: unknown): string | { readonly $expr: string } | undefined {
  if (typeof value === 'string') return value;
  const expr = exprOf(value);
  return expr !== undefined ? { $expr: expr } : undefined;
}

function readLlmNodeValues(node: StudioNode): LlmNodeValues {
  const nested = isRecord(node.llm) ? node.llm : null;
  const provider =
    typeof node.provider === 'string' && node.provider.trim()
      ? node.provider.trim()
      : typeof nested?.provider === 'string' && nested.provider.trim()
        ? nested.provider.trim()
        : 'openai';
  const model =
    typeof node.model === 'string'
      ? node.model
      : typeof nested?.model === 'string'
        ? nested.model
        : '';
  const system =
    readExprOrString(node.system) ??
    readExprOrString(node.systemPrompt) ??
    readExprOrString(nested?.system) ??
    readExprOrString(nested?.systemPrompt) ??
    '';
  const instructions =
    readExprOrString(node.instructions) ??
    readExprOrString(nested?.instructions) ??
    '';
  const credentialRef =
    typeof node.credentialRef === 'string'
      ? node.credentialRef
      : typeof nested?.credentialRef === 'string'
        ? nested.credentialRef
        : '';
  const endpointUrl =
    typeof node.endpointUrl === 'string'
      ? node.endpointUrl
      : typeof nested?.endpointUrl === 'string'
        ? nested.endpointUrl
        : '';
  const maxTokens =
    typeof node.maxTokens === 'number' && Number.isFinite(node.maxTokens)
      ? node.maxTokens
      : typeof nested?.maxTokens === 'number' && Number.isFinite(nested.maxTokens)
        ? nested.maxTokens
        : undefined;
  const temperature =
    typeof node.temperature === 'number' && Number.isFinite(node.temperature)
      ? node.temperature
      : typeof nested?.temperature === 'number' && Number.isFinite(nested.temperature)
        ? nested.temperature
        : undefined;
  const maxCostUsd =
    typeof node.maxCostUsd === 'number' && Number.isFinite(node.maxCostUsd)
      ? node.maxCostUsd
      : typeof nested?.maxCostUsd === 'number' && Number.isFinite(nested.maxCostUsd)
        ? nested.maxCostUsd
        : undefined;
  const timeoutMs =
    typeof node.timeoutMs === 'number' && Number.isFinite(node.timeoutMs)
      ? node.timeoutMs
      : undefined;
  const outputSchema =
    node.outputSchema !== undefined
      ? node.outputSchema
      : nested?.responseSchema !== undefined
        ? nested.responseSchema
        : nested?.outputSchema;
  return {
    provider,
    model,
    system,
    instructions,
    credentialRef,
    endpointUrl,
    maxTokens,
    temperature,
    maxCostUsd,
    timeoutMs,
    outputSchema,
  };
}

function LlmNodeFields({
  node,
  disabled,
  connectProfileSlug,
  connectedAccounts,
  autocompleteSuggestions = [],
  onChange,
  exprCtx,
}: CoreNodeFieldsProps) {
  const values = readLlmNodeValues(node);
  const profileSlug = connectProfileSlug?.trim() || 'default';
  const secretOptions = (connectedAccounts ?? []).filter(acc => acc.enabled && acc.credentialRef);

  const [maxTokensDraft, setMaxTokensDraft] = useState(() =>
    values.maxTokens !== undefined ? String(values.maxTokens) : '',
  );
  const [syncedMaxTokens, setSyncedMaxTokens] = useState<number | undefined>(values.maxTokens);
  if (syncedMaxTokens !== values.maxTokens) {
    setSyncedMaxTokens(values.maxTokens);
    setMaxTokensDraft(values.maxTokens !== undefined ? String(values.maxTokens) : '');
  }

  const [temperatureDraft, setTemperatureDraft] = useState(() =>
    values.temperature !== undefined ? String(values.temperature) : '',
  );
  const [syncedTemperature, setSyncedTemperature] = useState<number | undefined>(values.temperature);
  if (syncedTemperature !== values.temperature) {
    setSyncedTemperature(values.temperature);
    setTemperatureDraft(values.temperature !== undefined ? String(values.temperature) : '');
  }

  const [maxCostDraft, setMaxCostDraft] = useState(() =>
    values.maxCostUsd !== undefined ? String(values.maxCostUsd) : '',
  );
  const [syncedMaxCost, setSyncedMaxCost] = useState<number | undefined>(values.maxCostUsd);
  if (syncedMaxCost !== values.maxCostUsd) {
    setSyncedMaxCost(values.maxCostUsd);
    setMaxCostDraft(values.maxCostUsd !== undefined ? String(values.maxCostUsd) : '');
  }

  const [timeoutDraft, setTimeoutDraft] = useState(() =>
    values.timeoutMs !== undefined ? String(values.timeoutMs) : '',
  );
  const [syncedTimeout, setSyncedTimeout] = useState<number | undefined>(values.timeoutMs);
  if (syncedTimeout !== values.timeoutMs) {
    setSyncedTimeout(values.timeoutMs);
    setTimeoutDraft(values.timeoutMs !== undefined ? String(values.timeoutMs) : '');
  }

  const externalSchemaSig = values.outputSchema === undefined ? '' : JSON.stringify(values.outputSchema);
  const [schemaDraft, setSchemaDraft] = useState(() =>
    values.outputSchema === undefined ? '' : JSON.stringify(values.outputSchema, null, 2),
  );
  const [syncedSchemaSig, setSyncedSchemaSig] = useState<string>(externalSchemaSig);
  const [schemaError, setSchemaError] = useState('');
  if (syncedSchemaSig !== externalSchemaSig) {
    setSyncedSchemaSig(externalSchemaSig);
    setSchemaDraft(values.outputSchema === undefined ? '' : JSON.stringify(values.outputSchema, null, 2));
    setSchemaError('');
  }

  const commitLlmPatch = (
    patch: Partial<{
      provider: string;
      model: string;
      system: unknown;
      instructions: unknown;
      input: unknown;
      maxTokens: number | undefined;
      temperature: number | undefined;
      maxCostUsd: number | undefined;
      credentialRef: string | undefined;
      endpointUrl: string | undefined;
      timeoutMs: number | undefined;
      outputSchema: unknown;
    }>,
  ) => {
    const current = readLlmNodeValues(node);
    const merged = {
      provider: Object.hasOwn(patch, 'provider') ? patch.provider : current.provider,
      model: Object.hasOwn(patch, 'model') ? patch.model : current.model,
      system: Object.hasOwn(patch, 'system') ? patch.system : current.system,
      instructions: Object.hasOwn(patch, 'instructions') ? patch.instructions : current.instructions,
      credentialRef: Object.hasOwn(patch, 'credentialRef') ? patch.credentialRef : current.credentialRef,
      endpointUrl: Object.hasOwn(patch, 'endpointUrl') ? patch.endpointUrl : current.endpointUrl,
      maxTokens: Object.hasOwn(patch, 'maxTokens') ? patch.maxTokens : current.maxTokens,
      temperature: Object.hasOwn(patch, 'temperature') ? patch.temperature : current.temperature,
      maxCostUsd: Object.hasOwn(patch, 'maxCostUsd') ? patch.maxCostUsd : current.maxCostUsd,
      timeoutMs: Object.hasOwn(patch, 'timeoutMs') ? patch.timeoutMs : current.timeoutMs,
      outputSchema: Object.hasOwn(patch, 'outputSchema') ? patch.outputSchema : current.outputSchema,
    };

    const next: StudioNode = { ...node };
    delete next.llm;
    delete next.systemPrompt;
    delete next.allowedTools;
    delete next.mutationPolicy;
    next.sideEffects = 'none';

    const setOrDelete = (key: string, value: unknown) => {
      if (value === undefined || value === '') delete next[key];
      else next[key] = value;
    };

    setOrDelete('provider', merged.provider);
    setOrDelete('model', merged.model);
    setOrDelete('system', merged.system);
    setOrDelete('instructions', merged.instructions);
    setOrDelete('credentialRef', merged.credentialRef);
    setOrDelete('endpointUrl', merged.provider === 'gateway' ? merged.endpointUrl : undefined);
    setOrDelete('maxTokens', merged.maxTokens);
    setOrDelete('temperature', merged.temperature);
    setOrDelete('maxCostUsd', merged.maxCostUsd);
    setOrDelete('timeoutMs', merged.timeoutMs);
    if (merged.outputSchema === undefined) delete next.outputSchema;
    else next.outputSchema = merged.outputSchema;
    if (Object.hasOwn(patch, 'input')) {
      if (patch.input === undefined) delete next.input;
      else next.input = patch.input;
    }

    onChange(next);
  };

  const providerOptions = [
    ...((LLM_PROVIDERS as readonly string[]).includes(values.provider)
      ? []
      : [{ value: values.provider, label: values.provider }]),
    ...LLM_PROVIDERS.map(provider => ({ value: provider, label: provider })),
  ];

  return (
    <section className="studio-inspector-section" aria-label="LLM call settings">
      <div className="grid grid-cols-2 gap-2">
        <label className="studio-field">
          <span className="studio-field-label">Provider</span>
          <EditorSelect
            aria-label="LLM provider"
            disabled={disabled}
            value={values.provider}
            options={providerOptions}
            onValueChange={selected => commitLlmPatch({ provider: selected })}
          />
        </label>

        <label className="studio-field">
          <span className="studio-field-label">Model</span>
          <input
            aria-label="LLM model"
            className="studio-input mono"
            disabled={disabled}
            placeholder="gpt-4o-mini"
            value={values.model}
            onChange={event => commitLlmPatch({ model: event.target.value })}
          />
        </label>
      </div>

      {values.provider === 'gateway' && (
        <label className="studio-field">
          <span className="studio-field-label">Gateway endpoint URL</span>
          <input
            aria-label="LLM gateway URL"
            className="studio-input mono"
            disabled={disabled}
            placeholder="https://gateway.example.com/v1"
            value={values.endpointUrl}
            onChange={event => commitLlmPatch({ endpointUrl: event.target.value })}
          />
        </label>
      )}

      <label className="studio-field">
        <span className="studio-field-label">Credential reference</span>
        <input
          aria-label="LLM credential reference"
          className="studio-input mono"
          disabled={disabled}
          placeholder={`connect:${profileSlug}/openai_api_key`}
          value={values.credentialRef}
          onChange={event => commitLlmPatch({ credentialRef: event.target.value })}
        />
        <span className="studio-help">Format: connect:{profileSlug}/&lt;key&gt;. Raw API keys are blocked.</span>
      </label>

      {secretOptions.length > 0 && (
        <EditorSelect
          aria-label="Pick LLM credential"
          disabled={disabled}
          value={values.credentialRef}
          onValueChange={selected => {
            if (selected) commitLlmPatch({ credentialRef: selected });
          }}
          options={[
            { value: '', label: 'Use a connected account credential' },
            ...secretOptions.map(acc => ({
              value: acc.credentialRef!,
              label: `${acc.displayName} (${acc.credentialRef})`,
            })),
          ]}
        />
      )}

      <TemplateExpressionField
        fieldKey={`${node.id}:system`}
        label="System prompt"
        ariaLabel="System prompt"
        value={values.system}
        suggestions={autocompleteSuggestions}
        multiline
        rows={3}
        disabled={disabled}
        placeholder="Optional system guidance for role, tone, or rules."
        exprPlaceholder='concat("Respond for tenant ", vars.tenant)'
        dataAttribute="llm-system"
        onChange={nextSystem => commitLlmPatch({ system: nextSystem })}
      />

      <TemplateExpressionField
        fieldKey={`${node.id}:instructions`}
        label="Instructions"
        ariaLabel="LLM instructions"
        value={values.instructions}
        suggestions={autocompleteSuggestions}
        multiline
        rows={4}
        disabled={disabled}
        placeholder="Summarize order {{ trigger.order_number }} for {{ trigger.customer.email }}"
        exprPlaceholder='concat("Summarize order ", trigger.order_number)'
        dataAttribute="llm-instructions"
        onChange={nextInstructions => commitLlmPatch({ instructions: nextInstructions })}
      />

      <BodyEditor
        label="Input"
        value={node.input}
        disabled={disabled}
        exprCtx={exprCtx}
        onChange={nextInput => commitLlmPatch({ input: nextInput })}
      />

      <div className="grid grid-cols-2 gap-2">
        <label className="studio-field">
          <span className="studio-field-label">Max tokens</span>
          <input
            type="number"
            min={1}
            max={LLM_MAX_TOKENS}
            aria-label="Max tokens"
            className="studio-input mono"
            disabled={disabled}
            placeholder="1024"
            value={maxTokensDraft}
            onChange={event => {
              const raw = event.target.value;
              setMaxTokensDraft(raw);
              if (!raw.trim()) {
                setSyncedMaxTokens(undefined);
                commitLlmPatch({ maxTokens: undefined });
                return;
              }
              const parsed = Number(raw);
              if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= LLM_MAX_TOKENS) {
                setSyncedMaxTokens(parsed);
                commitLlmPatch({ maxTokens: parsed });
              }
            }}
          />
        </label>

        <label className="studio-field">
          <span className="studio-field-label">Temperature</span>
          <input
            type="number"
            min={0}
            max={2}
            step="0.1"
            aria-label="Temperature"
            className="studio-input mono"
            disabled={disabled}
            placeholder="0.2"
            value={temperatureDraft}
            onChange={event => {
              const raw = event.target.value;
              setTemperatureDraft(raw);
              if (!raw.trim()) {
                setSyncedTemperature(undefined);
                commitLlmPatch({ temperature: undefined });
                return;
              }
              const parsed = Number(raw);
              if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2) {
                setSyncedTemperature(parsed);
                commitLlmPatch({ temperature: parsed });
              }
            }}
          />
        </label>

        <label className="studio-field">
          <span className="studio-field-label">Max cost (USD)</span>
          <input
            type="number"
            min={0.0001}
            max={LLM_MAX_COST_USD}
            step="0.01"
            aria-label="Max cost (USD)"
            className="studio-input mono"
            disabled={disabled}
            placeholder="0.50"
            value={maxCostDraft}
            onChange={event => {
              const raw = event.target.value;
              setMaxCostDraft(raw);
              if (!raw.trim()) {
                setSyncedMaxCost(undefined);
                commitLlmPatch({ maxCostUsd: undefined });
                return;
              }
              const parsed = Number(raw);
              if (Number.isFinite(parsed) && parsed > 0 && parsed <= LLM_MAX_COST_USD) {
                setSyncedMaxCost(parsed);
                commitLlmPatch({ maxCostUsd: parsed });
              }
            }}
          />
        </label>

        <label className="studio-field">
          <span className="studio-field-label">Timeout (ms)</span>
          <input
            type="number"
            min={1000}
            max={LLM_MAX_TIMEOUT_MS}
            aria-label="LLM timeout in milliseconds"
            className="studio-input mono"
            disabled={disabled}
            placeholder="30000"
            value={timeoutDraft}
            onChange={event => {
              const raw = event.target.value;
              setTimeoutDraft(raw);
              if (!raw.trim()) {
                setSyncedTimeout(undefined);
                commitLlmPatch({ timeoutMs: undefined });
                return;
              }
              const parsed = Number(raw);
              if (Number.isSafeInteger(parsed) && parsed >= 1000 && parsed <= LLM_MAX_TIMEOUT_MS) {
                setSyncedTimeout(parsed);
                commitLlmPatch({ timeoutMs: parsed });
              }
            }}
          />
        </label>
      </div>

      <div className="studio-field">
        <label className="studio-field">
          <span className="studio-field-label">Output schema (JSON)</span>
          <textarea
            aria-label="Output schema JSON"
            className="studio-textarea mono"
            rows={5}
            spellCheck={false}
            disabled={disabled}
            placeholder={'{\n  "type": "object",\n  "properties": { "summary": { "type": "string" } }\n}'}
            value={schemaDraft}
            onChange={event => {
              const raw = event.target.value;
              setSchemaDraft(raw);
              if (!raw.trim()) {
                setSchemaError('');
                setSyncedSchemaSig('');
                commitLlmPatch({ outputSchema: undefined });
                return;
              }
              try {
                const parsed: unknown = JSON.parse(raw);
                if (!isRecord(parsed)) {
                  setSchemaError('Output schema must be a JSON object.');
                  return;
                }
                setSchemaError('');
                setSyncedSchemaSig(JSON.stringify(parsed));
                commitLlmPatch({ outputSchema: parsed });
              } catch {
                setSchemaError('Enter valid JSON for the output schema.');
              }
            }}
          />
        </label>
        {schemaError && (
          <p className="studio-error" role="alert">
            {schemaError}
          </p>
        )}
      </div>

      <p className="studio-help">
        Side effects are fixed to none (read-only). Pure LLM calls have no side effects — use Agent or Agent loop for tool use.
      </p>
    </section>
  );
}

export function DataAndCoreNodeFields(props: CoreNodeFieldsProps) {
  switch (props.node.type) {
    case 'transform':
      return <TransformNodeFields {...props} />;
    case 'respond_to_webhook':
      return <RespondToWebhookFields {...props} />;
    case 'parallel':
      return <ParallelNodeFields {...props} />;
    case 'stop_and_error':
      return <StopAndErrorNodeFields {...props} />;
    case 'split_out':
      return <SplitOutNodeFields {...props} />;
    case 'aggregate':
      return <AggregateNodeFields {...props} />;
    case 'sort':
      return <SortNodeFields {...props} />;
    case 'limit':
      return <LimitNodeFields {...props} />;
    case 'dedupe':
      return <DedupeNodeFields {...props} />;
    case 'compare_datasets':
      return <CompareDatasetsNodeFields {...props} />;
    case 'llm':
      return <LlmNodeFields {...props} />;
    case 'agent':
    case 'agent_loop':
      return <AgentNodeFields {...props} />;
    default:
      return null;
  }
}
