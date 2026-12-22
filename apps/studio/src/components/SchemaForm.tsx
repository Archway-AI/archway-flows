'use client';

import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ExpressionEditor } from './ExpressionEditor';
import { DataPillPicker } from './DataPillPicker';
import type { UpstreamPath } from '../lib/upstream-schema';
import type { BrowserWasmKernel } from '../lib/wasm-preview';
import { generateDefaultsFromSchema } from '../lib/palette';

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
  disabled?: boolean;
  required?: boolean;
  allowExpressions?: boolean;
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
  disabled,
  required,
  allowExpressions = true,
  expressionPaths,
  allowedIds,
  previewContext,
  wasmKernel,
}: SchemaFormProps) {
  const expression = allowExpressions && isExprObject(value);
  const [mode, setMode] = useState<'literal' | 'expr'>(expression ? 'expr' : 'literal');
  const [mapperOpen, setMapperOpen] = useState(false);

  useEffect(() => {
    setMode(expression ? 'expr' : 'literal');
  }, [expression]);

  const name = label ?? schema.title ?? 'Value';
  const objectValue = isRecord(value) && !expression ? value : {};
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

  return (
    <div className="studio-field">
      <div className="studio-field-heading">
        <span className="studio-field-label">
          {name}
          {required ? <span className="studio-required"> required</span> : null}
        </span>
        {allowExpressions && (
          <div className="studio-toolbar-group">
            {mode === 'literal' && isLeafField && hasMapFields && !disabled && (
              <button
                type="button"
                className="studio-segment-btn"
                aria-expanded={mapperOpen}
                onClick={() => setMapperOpen(prev => !prev)}
              >
                Map field
              </button>
            )}
            <div className="studio-segmented" role="group" aria-label={`${name} value mode`}>
              <button
                type="button"
                className="studio-segment-btn"
                disabled={disabled}
                aria-pressed={mode === 'literal'}
                onClick={switchToLiteral}
              >
                Literal
              </button>
              <button
                type="button"
                className="studio-segment-btn mono"
                disabled={disabled}
                aria-pressed={mode === 'expr'}
                onClick={switchToExpr}
              >
                $expr
              </button>
            </div>
          </div>
        )}
      </div>

      {schema.description && <p className="studio-help">{schema.description}</p>}

      {mode === 'literal' && mapperOpen && isLeafField && hasMapFields && !disabled && (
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
      )}

      {mode === 'expr' ? (
        <ExpressionEditor
          label={name}
          value={expression ? value.$expr : ''}
          disabled={disabled}
          paths={expressionPaths}
          allowedIds={allowedIds}
          previewContext={previewContext}
          wasmKernel={wasmKernel}
          onChange={next => onChange({ $expr: next })}
        />
      ) : schema.enum ? (
        <select
          aria-label={name}
          className="studio-input"
          disabled={disabled}
          value={value === undefined ? '' : JSON.stringify(value)}
          onChange={event => {
            if (!event.target.value) {
              onChange('');
              return;
            }
            onChange(JSON.parse(event.target.value));
          }}
        >
          <option value="">Select an option</option>
          {schema.enum.map(option => {
            const encoded = JSON.stringify(option);
            return (
              <option key={encoded} value={encoded}>
                {String(option)}
              </option>
            );
          })}
        </select>
      ) : schema.type === 'object' || schema.properties ? (
        <div className="studio-field-group">
          {Object.entries(schema.properties ?? {}).length > 0 ? (
            Object.entries(schema.properties ?? {}).map(([key, property]) => (
              <SchemaForm
                key={key}
                label={property.title ?? key}
                allowExpressions={allowExpressions}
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
              />
            ))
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
        <select
          aria-label={name}
          className="studio-input"
          disabled={disabled}
          value={String(value === true)}
          onChange={event => onChange(event.target.value === 'true')}
        >
          <option value="false">False</option>
          <option value="true">True</option>
        </select>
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
