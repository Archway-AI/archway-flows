'use client';

import { Disclosure } from '@archwayai/ui/ui';
import { EditorSelect } from './EditorSelect';

import { Plus, Trash2 } from 'lucide-react';
import { createPortal } from 'react-dom';
import { displayField } from '../lib/display-values';
import { validateExpressionPreview } from '../lib/upstream-schema';
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { ExpressionEditor } from './ExpressionEditor';
import { DataPillPicker } from './DataPillPicker';
import type { UpstreamPath } from '../lib/upstream-schema';
import type { BrowserWasmKernel } from '../lib/wasm-preview';
import { generateDefaultsFromSchema } from '../lib/palette';

export const SourceTarget = createContext<HTMLDivElement | null>(null);
export const RepairTarget = createContext<HTMLDivElement | null>(null);
export const ExpressionTarget = createContext<HTMLDivElement | null>(null);

function fieldName(key: string) {
  if (key === 'order_id') return 'Order';
  const words = key.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export type JsonSchema = {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  default?: unknown;
  required?: string[];
  minimum?: number;
  maximum?: number;
};

interface SchemaFormProps {
  schema: JsonSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  label?: string;
  hideLabel?: boolean;
  disabled?: boolean;
  required?: boolean;
  inlineEditor?: boolean;
  allowExpressions?: boolean;
  mapInEditor?: boolean;
  expressionPaths?: readonly UpstreamPath[];
  allowedIds?: Iterable<string>;
  previewContext?: Record<string, unknown>;
  wasmKernel?: BrowserWasmKernel | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isExprObject = (value: unknown): value is { $expr: string } =>
  isRecord(value) && Object.keys(value).length === 1 && typeof value.$expr === 'string';

export function SchemaForm({
  schema,
  value,
  onChange,
  label,
  hideLabel,
  disabled,
  required,
  inlineEditor,
  allowExpressions = true,
  mapInEditor = false,
  expressionPaths,
  allowedIds,
  previewContext,
  wasmKernel,
}: SchemaFormProps) {
  const expression = isExprObject(value);
  const editorTarget = useContext(ExpressionTarget);
  const issueId = useId();
  const sourceTarget = useContext(SourceTarget);
  const repairTarget = useContext(RepairTarget);
  const controls = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'literal' | 'expr'>(expression ? 'expr' : 'literal');
  const [mapperOpen, setMapperOpen] = useState(false);

  useEffect(() => {
    setMode(expression ? 'expr' : 'literal');
  }, [expression]);

  const name = label ?? schema.title ?? 'Value';
  const objectValue = isRecord(value) && !expression ? value : {};
  const [noteInEditor] = useState(() => objectValue.note == null);
  const values = Array.isArray(value) ? value : [];
  const requiredFields = new Set(schema.required ?? []);
  const isLeafField = schema.type !== 'object' && !schema.properties && schema.type !== 'array';
  const hasMapFields = allowExpressions && Boolean(expressionPaths?.some(item => item.group !== 'functions'));

  function switchToLiteral() {
    setMode('literal');
    if (expression) {
      const fallback = generateDefaultsFromSchema(schema as Parameters<typeof generateDefaultsFromSchema>[0]);
      onChange(fallback ?? '');
    }
  }

  function switchToExpr() {
    setMode('expr');
    if (!expression) {
      onChange({ $expr: '' });
    }
  }

  const path = expression ? expressionPaths?.find(item => item.path === value.$expr) : undefined;
  const display = expression ? (path?.sourceLabel && path.fieldLabel
    ? `${path.fieldLabel === 'order_id' ? 'Order number' : fieldName(path.fieldLabel)} from ${path.sourceLabel}`
    : value.$expr ? 'Calculation' : 'Empty expression') : '';
  const issue = mode === 'expr' && expression ? validateExpressionPreview(value.$expr, allowedIds ?? []).error
    : required && (value == null || (typeof value === 'string' && !value.trim())) ? `Enter ${name.toLowerCase()}.` : '';
  const missingStep = issue?.startsWith('Unknown upstream step:');
  const target = missingStep && repairTarget ? repairTarget : editorTarget;
  const candidates = missingStep ? expressionPaths?.filter(item =>
    item.group !== 'functions' && item.sourceLabel && item.fieldLabel) ?? [] : [];
  const matching = expression && candidates.find(item => item.path.split('.').at(-1) === value.$expr.split('.').at(-1));
  const source = matching || candidates[0];
  const related = candidates.find(item => item.sourceId === source?.sourceId &&
    item.fieldLabel !== source?.fieldLabel && item.type !== source?.type);
  function openEditor() {
    const area = controls.current;
    const details = area?.closest('details');
    for (let fold = details; fold; fold = fold.parentElement?.closest('details')) fold.open = true;
    const input = area?.querySelector('input') ?? area?.querySelector('button');
    input?.focus();
    area?.scrollIntoView({ block: 'nearest' });
  }
  const mapButton = mode === 'literal' && isLeafField && hasMapFields && !disabled && (
    <button type="button" className="studio-segment-btn" aria-expanded={mapperOpen}
      onClick={() => setMapperOpen(prev => !prev)}>Map field</button>
  );
  const mapper = mode === 'literal' && mapperOpen && isLeafField && hasMapFields && !disabled && (
        <DataPillPicker
          paths={expressionPaths ?? []}
          disabled={disabled}
          label={`Map ${name} from upstream data`}
          onPick={path => {
            setMapperOpen(false);
            setMode('expr');
            onChange({ $expr: path });
          }}
        />
      );
  const editor = <div ref={controls} className="studio-field">
        {mapInEditor && <>{mapButton}{mapper}</>}
        <span className={missingStep || inlineEditor ? 'studio-sr-only' : undefined}>{name}</span>
        {allowExpressions && <div className="studio-toolbar-group studio-value-mode">
          <button type="button" className="studio-button" disabled={disabled} aria-pressed={mode === 'literal'} onClick={switchToLiteral}>{missingStep ? 'Fixed value' : 'Literal'}</button>
          <button type="button" className="studio-button" disabled={disabled} aria-pressed={mode === 'expr'} onClick={switchToExpr}>{missingStep ? 'Calculation' : 'Expression'}</button>
        </div>}
        {mode === 'expr' && (
        <ExpressionEditor
          missingSource={missingStep}
          label={name}
          value={expression ? value.$expr : ''}
          disabled={disabled || !allowExpressions}
          paths={expressionPaths}
          allowedIds={allowedIds}
          previewContext={previewContext}
          wasmKernel={wasmKernel}
          onChange={next => onChange({ $expr: next })}
        />
        )}
  </div>;

  const sourceDetails = <>
      {source && <section className="grid gap-2">
        <h3>Data from earlier steps</h3>
        {[source, related].map(item => item && (
          <div key={item.path} className="flex justify-between gap-2 text-[13px]">
            <span className="studio-muted">{item.sourceLabel}</span>
            <span>{displayField(item.fieldLabel!.replace(/^properties[. ]/i, '').replace(/_cents$/, ' in cents'))}
              {item.type && ` · ${item.type === 'string' ? 'text' : item.type}`}</span>
          </div>
        ))}
      </section>}
      {mode === 'expr' && issue && <p id={issueId} role="alert"><button type="button" className="studio-field-problem text-left text-ds-danger" onClick={openEditor}>{missingStep ? 'This field references a step that is no longer available.' : issue}</button></p>}
  </>;

  return (
    <div className={missingStep ? 'studio-field col-span-full' : 'studio-field'}>
      {!hideLabel && <div className="studio-field-heading">
        <span className="studio-field-label">
          {name}
          {required && <span className="studio-sr-only"> required</span>}
        </span>
        {!mapInEditor && mapButton}
      </div>}

      {(schema.minimum !== undefined || schema.maximum !== undefined) &&
        <p className="studio-help">{[schema.minimum !== undefined && `Minimum ${schema.minimum}`, schema.maximum !== undefined && `Maximum ${schema.maximum}`].filter(Boolean).join(' · ')}</p>}
      {schema.description && <p className="studio-help">{schema.description}</p>}

      {!mapInEditor && mapper}
      {mode === 'expr' && (
        <button type="button" aria-invalid={missingStep || undefined} aria-describedby={missingStep ? issueId : undefined} className="studio-input studio-source-button flex justify-between items-center text-left" onClick={openEditor}>
          {missingStep && <span className="studio-sr-only">Unavailable. </span>}
          {missingStep ? matching ? `From ${matching.sourceLabel}` : 'Choose a replacement' :
            path?.sourceLabel && name === 'Order' ? <><span className="studio-source-long">{display}</span><span className="studio-source-short">From {path.sourceLabel}</span></> : display}
          <span className="studio-source-arrow" aria-hidden="true">⌄</span>
        </button>
      )}
      {sourceTarget && missingStep ? createPortal(sourceDetails, sourceTarget) : sourceDetails}
      {issue && mode !== 'expr' && <p className="studio-error" role="alert">{issue}</p>}
      {allowExpressions || expression ? inlineEditor ? editor : target ? createPortal(editor, target) :
        <Disclosure summary={missingStep ? 'For developers' : 'Expression editor'}>{editor}</Disclosure> : null}
      {mode === 'expr' ? null : schema.enum ? (
        <EditorSelect
          aria-label={name}
          disabled={disabled}
          value={value === undefined ? '' : JSON.stringify(value)}
          onValueChange={selected => {
            if (!selected) {
              onChange('');
              return;
            }
            onChange(JSON.parse(selected));
          }}
          options={[
            { value: "", label: "Select an option" },
            ...schema.enum.map(option => {
            const encoded = JSON.stringify(option);
            return (
              { value: encoded, label: String(option) }
            );
          }),
          ]}
        />
      ) : schema.type === 'object' || schema.properties ? (
        <div className="studio-field-group">
          {Object.entries(schema.properties ?? {}).length > 0 ? (
            Object.entries(schema.properties ?? {}).map(([key, property]) => {
              const field = <SchemaForm
                key={key}
                label={fieldName(property.title ?? key)}
                allowExpressions={allowExpressions}
                mapInEditor={mapInEditor}
                expressionPaths={expressionPaths}
                allowedIds={allowedIds}
                previewContext={previewContext}
                wasmKernel={wasmKernel}
                schema={property}
                value={objectValue[key]}
                disabled={disabled}
                required={requiredFields.has(key)}
                onChange={next => {
                  const updated = { ...objectValue };
                  if (next === undefined) delete updated[key];
                  else updated[key] = next;
                  onChange(updated);
                }}
              />;
              return key === 'note' && !requiredFields.has(key) && target && mapInEditor && noteInEditor
                ? createPortal(field, target, key) : field;
            })
          ) : (
            <p className="studio-help">No schema parameters declared for this operation.</p>
          )}
        </div>
      ) : schema.type === 'array' ? (
        <div className="studio-field-group">
          {values.map((item, index) => (
            <div key={index} className="studio-array-item">
              <SchemaForm
                allowExpressions={allowExpressions}
                mapInEditor={mapInEditor}
                expressionPaths={expressionPaths}
                allowedIds={allowedIds}
                previewContext={previewContext}
                wasmKernel={wasmKernel}
                schema={schema.items ?? { type: 'string' }}
                label={`${name} ${index + 1}`}
                value={item}
                disabled={disabled}
                onChange={next =>
                  onChange(values.map((entry, idx) => (idx === index ? next : entry)))
                }
              />
              <button
                type="button"
                className="studio-button"
                disabled={disabled}
                onClick={() => onChange(values.filter((_, idx) => idx !== index))}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>Remove</span>
              </button>
            </div>
          ))}
          <button
            type="button"
            className="studio-button"
            disabled={disabled}
            onClick={() => {
              const nextDefault =
                generateDefaultsFromSchema(schema.items as Parameters<typeof generateDefaultsFromSchema>[0]) ?? '';
              onChange([...values, nextDefault]);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            <span>Add item</span>
          </button>
        </div>
      ) : schema.type === 'boolean' ? (
        <EditorSelect
          aria-label={name}
          disabled={disabled}
          value={String(value === true)}
          onValueChange={selected => onChange(selected === 'true')}
          options={[
            { value: "false", label: "False" },
            { value: "true", label: "True" },
          ]}
        />
      ) : (
        <input
          aria-label={name}
          className="studio-input"
          disabled={disabled}
          type={schema.type === 'number' || schema.type === 'integer' ? 'number' : 'text'}
          step={schema.type === 'integer' ? 1 : undefined}
          min={schema.minimum}
          max={schema.maximum}
          value={typeof value === 'string' || typeof value === 'number' ? value : ''}
          onChange={event => {
            if (schema.type === 'number' || schema.type === 'integer') {
              onChange(event.target.value === '' ? (!allowExpressions && !required ? undefined : '') : Number(event.target.value));
            } else {
              onChange(!allowExpressions && !required && event.target.value === '' ? undefined : event.target.value);
            }
          }}
        />
      )}
    </div>
  );
}
