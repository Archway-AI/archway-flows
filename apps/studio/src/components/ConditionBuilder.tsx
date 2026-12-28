'use client';

import { displayField } from '../lib/display-values';
import { Checkbox, Disclosure } from '@archwayai/ui/ui';
import { EditorSelect } from './EditorSelect';

import { ChevronDown, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { filterBlockerMessage } from '../lib/code-input-draft';
import {
  ADD_REFUSAL_NOTES,
  CONDITION_LEAD_INS,
  CONDITION_LIMITS,
  COMBINATOR_LABELS,
  EMPTY_FIELD_NOTE,
  MODE_LABELS,
  OPERATOR_LABELS,
  VALUE_TYPE_LABELS,
  addCondition,
  addGroup,
  addRefusal,
  applyConditionJsonEdit,
  choicesToText,
  classifyCondition,
  clampChoicesText,
  clampPath,
  conditionJsonView,
  conditionLeaves,
  conditionLimitNotices,
  conditionRowLabel,
  describeCondition,
  focusTargetAfterRemove,
  formulaToShow,
  isBuilderLeaf,
  isFormulaCondition,
  leafIndexBefore,
  modesFor,
  nodeAt,
  operatorChoicesFor,
  parseChoices,
  pathProblem,
  removeAt,
  rememberLeavingMode,
  replacementConditions,
  setCombinatorAt,
  showsEmptyFieldNote,
  showsIgnoreCapitals,
  updateNodeAt,
  valueLimitFor,
  valueLimitNotice,
  type Combinator,
  type ConditionField,
  type ConditionMode,
  type ConditionNode,
  type ConditionPlace,
  type FieldKind,
  type FilterDraftEntry,
  type ModeMemory,
  type NodePath,
  type OperatorKey,
  type RowDraft,
  type ValueType,
} from '../lib/condition-builder';
import {
  buildEntry,
  editRow,
  entryState,
  remapRows,
  viewRow,
  type EntryState,
  type KindOf,
  type RowEdit,
  type RowView,
} from '../lib/condition-row';
import type { UpstreamPath } from '../lib/upstream-schema';
import { previewFilter, type BrowserWasmKernel } from '../lib/wasm-preview';
import { ExpressionEditor } from './ExpressionEditor';

export interface ConditionBuilderProps {
  beforeControls?: ReactNode;
  developerTools?: ReactNode;
  place: ConditionPlace;
  label: string;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  fields?: readonly ConditionField[];
  draft?: FilterDraftEntry;
  onDraftChange?: (entry: FilterDraftEntry) => void;
  previewContext?: unknown;
  wasmKernel?: BrowserWasmKernel | null;
  expressionPaths?: readonly UpstreamPath[];
  allowedIds?: Iterable<string>;
  initialMode?: ConditionMode;
}

type FocusTarget = { kind: 'field'; index: number } | { kind: 'add' } | { kind: 'json' } | null;

function ChoicesInput({
  label,
  view,
  disabled,
  onEdit,
}: {
  label: string;
  view: RowView;
  disabled?: boolean;
  onEdit: (edit: RowEdit) => void;
}) {
  const text = view.raw ?? choicesToText(view.leaf.values);
  const notice = parseChoices(text, view.type).notice;
  return (
    <span className="studio-condition-value">
      <textarea
        aria-label={`${label} choices`}
        className="studio-textarea"
        disabled={disabled}
        rows={3}
        spellCheck={false}
        value={text}
        onChange={event => onEdit({ kind: 'choices', text: clampChoicesText(event.target.value) })}
      />
      <span className="studio-help">One choice per line, up to {CONDITION_LIMITS.choices}.</span>
      {notice && <span className="studio-help" role="status">{notice}</span>}
    </span>
  );
}

function ValueEditor({
  label,
  view,
  kind,
  disabled,
  onEdit,
}: {
  label: string;
  view: RowView;
  kind: FieldKind;
  disabled?: boolean;
  onEdit: (edit: RowEdit) => void;
}) {
  const { leaf, widget } = view;
  if (widget === 'none') return <span className="studio-condition-value" />;
  if (widget === 'choices') return <ChoicesInput label={label} view={view} disabled={disabled} onEdit={onEdit} />;
  if (widget === 'number') {
    const text = view.raw ?? (typeof leaf.value === 'number' ? String(leaf.value) : typeof leaf.value === 'string' ? leaf.value : '');
    return (
      <span className="studio-condition-value">
        <input
          aria-label={`${label} value`}
          className="studio-input"
          disabled={disabled}
          inputMode="decimal"
          placeholder={leaf.value === null ? 'Nothing (null)' : undefined}
          value={text}
          onChange={event => onEdit({ kind: 'number', text: event.target.value })}
        />
      </span>
    );
  }
  if (widget === 'boolean') {
    const raw = typeof leaf.value === 'boolean' || leaf.value === null || leaf.value === '' ? null : String(leaf.value);
    const selected = raw !== null ? 'raw' : leaf.value === null ? 'null' : leaf.value === false ? 'false' : 'true';
    return (
      <span className="studio-condition-value">
        <EditorSelect
          aria-label={`${label} value`}
          disabled={disabled}
          value={selected}
          onValueChange={selected => onEdit({ kind: 'boolean', value: selected === 'true' })}
          options={[
            ...(leaf.value === null ? [{ value: "null", label: "Nothing (null)" }] : []),
            ...(raw !== null ? [{ value: "raw", label: raw }] : []),
            { value: "true", label: "Yes" },
            { value: "false", label: "No" },
          ]}
        />
      </span>
    );
  }
  const text = typeof leaf.value === 'string' ? leaf.value : leaf.value === null || leaf.value === undefined ? '' : String(leaf.value);
  const notice = valueLimitNotice(leaf, text);
  return (
    <span className="studio-condition-value">
      <input
        aria-label={`${label} value`}
        className="studio-input"
        disabled={disabled}
        maxLength={valueLimitFor(leaf)}
        placeholder={leaf.value === null ? 'Nothing (null)' : undefined}
        spellCheck={false}
        value={text}
        onChange={event => onEdit({ kind: 'text', text: event.target.value })}
      />
      {notice && text.length <= valueLimitFor(leaf) && <span className="studio-help" role="status">{notice}</span>}
      {kind === 'list' && <span className="studio-help">Matches a whole entry of the list.</span>}
    </span>
  );
}

function FieldPicker({
  label,
  path,
  fields,
  disabled,
  onTyped,
  onPick,
  onCommitTyped,
}: {
  label: string;
  path: string;
  fields: readonly ConditionField[];
  disabled?: boolean;
  onTyped: (path: string) => void;
  onPick: (path: string) => void;
  onCommitTyped: (path: string) => void;
}) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const [notice, setNotice] = useState<{ text: string | null; synced: string }>({ text: null, synced: path });
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const startPath = useRef(path);
  const known = fields.find(field => field.path === path);
  const customActive = fields.length === 0 || custom || (path !== '' && known === undefined);
  const buttonText = custom || (path !== '' && known === undefined) ? 'Other field' : known ? known.label : 'Choose a field';
  const shown = notice.synced === path ? notice.text : null;

  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    const target = root?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ?? root?.querySelector<HTMLElement>('[role="option"]');
    target?.focus();
  }, [open]);

  useEffect(() => {
    if (custom) inputRef.current?.focus();
  }, [custom]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const root = rootRef.current;
    if (!root) return;
    if (!open) {
      if (event.target === buttonRef.current) {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    event.preventDefault();
    const options = Array.from(root.querySelectorAll<HTMLElement>('[role="option"]'));
    const at = options.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown' ? Math.min(options.length - 1, at + 1) : Math.max(0, at - 1);
    options[next]?.focus();
  };

  return (
    <span
      className="studio-condition-value studio-field-picker"
      ref={rootRef}
      onKeyDown={onKeyDown}
      onBlur={event => {
        if (open && !event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      {fields.length > 0 && (
        <button
          type="button"
          ref={buttonRef}
          className="studio-input studio-field-button"
          data-condition-field
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          disabled={disabled}
          onClick={() => setOpen(current => !current)}
        >
          <span className="studio-sr-only">{label} field: </span>
          <span className={`studio-field-button-text${path === '' && !custom ? ' is-placeholder' : ''}`}>{buttonText}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}
      {open && (
        <div className="studio-field-menu" role="listbox" id={menuId} aria-label={`${label} fields`}>
          {fields.map(field => (
            <button
              type="button"
              role="option"
              className="studio-field-option"
              key={field.path}
              aria-selected={!custom && field.path === path}
              onClick={() => {
                setCustom(false);
                close(true);
                if (field.path !== path) onPick(field.path);
              }}
            >
              <span className="studio-field-option-name">{field.label}</span>
              <span className="studio-field-option-path mono">{field.path}</span>
            </button>
          ))}
          <button
            type="button"
            role="option"
            className="studio-field-option"
            aria-selected={custom || (path !== '' && known === undefined)}
            onClick={() => {
              setCustom(true);
              close(false);
            }}
          >
            <span className="studio-field-option-name">Other field</span>
            <span className="studio-field-option-path">Type a path such as order.total</span>
          </button>
        </div>
      )}
      {customActive && (
        <input
          aria-label={`${label} field path`}
          className="studio-input mono"
          data-condition-path-input
          data-condition-field={fields.length === 0 ? '' : undefined}
          disabled={disabled}
          maxLength={CONDITION_LIMITS.pathLength}
          placeholder="Choose a field"
          ref={inputRef}
          spellCheck={false}
          value={path}
          onFocus={() => {
            startPath.current = path;
          }}
          onChange={event => {
            const clamped = clampPath(event.target.value);
            setNotice({ text: clamped.notice, synced: clamped.path });
            onTyped(clamped.path);
          }}
          onBlur={() => {
            if (path !== startPath.current && pathProblem(path) === '') onCommitTyped(path);
          }}
        />
      )}
      {shown && <span className="studio-help" role="status">{shown}</span>}
    </span>
  );
}

function ConditionRow({
  label,
  stored,
  draft,
  fields,
  kindOf,
  disabled,
  onEdit,
  onRemove,
}: {
  label: string;
  stored: ConditionNode;
  draft: RowDraft | undefined;
  fields: readonly ConditionField[];
  kindOf: KindOf;
  disabled?: boolean;
  onEdit: (edit: RowEdit) => void;
  onRemove: (() => void) | undefined;
}) {
  const view = viewRow(stored, draft, kindOf);
  const { leaf } = view;
  const path = String(leaf.path ?? '');
  const kind = kindOf(path);
  const operators = operatorChoicesFor(kind, view.operator);
  const [pickedSource, setPickedSource] = useState<string>();
  const sources = [...new Set(fields.map(field => field.source ?? 'Start'))];
  const original = fields.find(field => field.path === path);
  const source = pickedSource ?? original?.source ?? sources[0] ?? 'Start';
  const available = fields.filter(field => (field.source ?? 'Start') === source);
  return (
    <div className="studio-condition-box" data-condition-leaf>
      {sources.length > 0 && <div className="studio-field">
        <span>Use a field from</span>
        <EditorSelect aria-label={label + ' source'} disabled={disabled}
          options={sources.map(value => ({ value, label: value }))} value={source} onValueChange={setPickedSource} />
      </div>}
      <span>Field</span>
      <div className="studio-condition-field-row">
        <FieldPicker
          label={label}
          path={original && !available.includes(original) ? '' : path}
          fields={available.map(field => ({ ...field, label: field.name ? displayField(field.name.replace(/^properties\./, '').replace(/_cents$/, '')) : field.label }))}
          disabled={disabled}
          onTyped={next => onEdit({ kind: 'path', path: next })}
          onPick={next => onEdit({ kind: 'field', path: next })}
          onCommitTyped={next => onEdit({ kind: 'field', path: next })}
        />
        {onRemove && <button type="button" className="studio-icon-button" aria-label={`Remove ${label}`} disabled={disabled} onClick={onRemove}>
          <X size={14} aria-hidden="true" />
        </button>}
      </div>
      {original && !available.includes(original) && <p role="status">Choose a field to replace {original.label}. Until then the saved field still applies.</p>}
      {view.issue && <p className="studio-help studio-condition-issue" role="alert" data-condition-issue>{view.issue}</p>}
      <span>Operator</span>
      <div className={`studio-condition-value-row${view.typeMenu ? ' has-type' : ''}`}>
        <EditorSelect
          aria-label={`${label} operator`}
          disabled={disabled}
          value={view.operator}
          onValueChange={selected => onEdit({ kind: 'op', op: selected as OperatorKey })}
          options={[
            ...operators.map(key => (
            { value: key, label: key === 'gte' ? 'Is greater than or equal to' : OPERATOR_LABELS[key] }
          )),
          ]}
        />
        {view.widget !== 'none' && <span className="studio-field-label">{/(_cents|Cents)$/.test(path) ? 'Value in cents' : 'Value'}</span>}
        <ValueEditor label={label} view={view} kind={kind} disabled={disabled} onEdit={onEdit} />
        {view.typeMenu && (
          <EditorSelect
            aria-label={`${label} value type`}
            disabled={disabled}
            value={view.type}
            onValueChange={selected => onEdit({ kind: 'type', type: selected as ValueType })}
            options={[
              ...view.typeOptions.map(type => (
              { value: type, label: VALUE_TYPE_LABELS[type] }
            )),
            ]}
          />
        )}
      </div>
      {showsIgnoreCapitals(leaf) && (
        <label className="studio-checkbox-row">
          <Checkbox
            disabled={disabled}
            checked={leaf.caseInsensitive === true}
            onCheckedChange={checked => onEdit({ kind: 'ignoreCapitals', on: checked === true })}
          />
          <span>Ignore capitals</span>
        </label>
      )}
      {view.note && <p className="studio-help">{view.note}</p>}
      {showsEmptyFieldNote(leaf) && <p className="studio-help">{EMPTY_FIELD_NOTE}</p>}
    </div>
  );
}

function CombinatorSelect({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: Combinator;
  disabled?: boolean;
  onChange: (next: Combinator) => void;
}) {
  return (
    <EditorSelect
      aria-label={label}
      disabled={disabled}
      value={value}
      onValueChange={selected => onChange(selected as Combinator)}
      options={[
        ...(['and', 'or'] as const).map(key => (
        { value: key, label: COMBINATOR_LABELS[key] }
      )),
      ]}
    />
  );
}

function ModeMenu({
  place,
  mode,
  label,
  onSelect,
}: {
  place: ConditionPlace;
  mode: ConditionMode;
  label: string;
  onSelect: (mode: ConditionMode) => void;
}) {
  return (
    <div className="studio-segmented studio-condition-modes" role="group" aria-label={`${label} editing mode`}>
      {modesFor(place).map(key => (
        <button
          key={key}
          type="button"
          className="studio-segment-btn"
          aria-pressed={mode === key}
          onClick={() => onSelect(key)}
        >
          {MODE_LABELS[key]}
        </button>
      ))}
    </div>
  );
}

export function ConditionBuilder({
  beforeControls,
  developerTools,
  place,
  label,
  value,
  onChange,
  disabled,
  fields = [],
  draft,
  onDraftChange,
  previewContext,
  wasmKernel,
  expressionPaths = [],
  allowedIds = [],
  initialMode,
}: ConditionBuilderProps) {
  const [local, setLocal] = useState<FilterDraftEntry | undefined>(undefined);
  const entry = onDraftChange !== undefined || draft !== undefined ? draft : local;
  const state: EntryState = entryState(entry, place, value, initialMode);
  const { mode, memory, rows } = state;
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<FocusTarget>(null);
  const leadIn = CONDITION_LEAD_INS[place];
  const kindOfValue = classifyCondition(value);
  const kindOf: KindOf = candidate => fields.find(field => field.path === candidate)?.kind ?? 'unknown';
  const blocker = filterBlockerMessage(value, entry, place === 'trigger');

  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const container = rootRef.current;
    if (!container) return;
    if (target.kind === 'add') container.querySelector<HTMLElement>('[data-condition-add]')?.focus();
    else if (target.kind === 'json') container.querySelector<HTMLElement>('[data-condition-json]')?.focus();
    else container.querySelectorAll<HTMLElement>('[data-condition-field]')[target.index]?.focus();
  });

  const setEntry = (next: FilterDraftEntry) => {
    setLocal(next);
    onDraftChange?.(next);
  };

  const writeEntry = (
    nextValue: unknown,
    patch: { mode?: ConditionMode; memory?: ModeMemory; rows?: Record<number, RowDraft>; json?: FilterDraftEntry },
  ) => {
    const nextState: EntryState = {
      mode: patch.mode ?? mode,
      memory: patch.memory ?? memory,
      rows: patch.rows ?? rows,
    };
    setEntry(buildEntry({ value: nextValue, place, state: nextState, kindOf, previous: entry, json: patch.json }));
  };

  const focusNewLeaf = (previous: unknown, next: unknown) => {
    const before = conditionLeaves(previous);
    const index = conditionLeaves(next).findIndex(leaf => !before.includes(leaf));
    pendingFocus.current = index >= 0 ? { kind: 'field', index } : null;
  };

  const commit = (next: unknown, patch: { rows?: Record<number, RowDraft>; json?: FilterDraftEntry } = {}) => {
    const nextRows = patch.rows ?? (patch.json ? {} : remapRows(value, next, rows));
    writeEntry(next, { json: patch.json, rows: nextRows });
    onChange(next);
  };

  const selectMode = (next: ConditionMode) => {
    if (next === mode) return;
    writeEntry(value, { mode: next, memory: rememberLeavingMode(memory, mode, value) });
  };

  const jsonError = conditionJsonView(value, entry, place).error;
  const rowIssues = kindOfValue.kind === 'builder'
    ? conditionLeaves(value).map((leaf, index) => viewRow(leaf, rows[index], kindOf).issue).filter(issue => issue !== '')
    : [];
  const previewable = mode !== 'formula'
    && blocker === ''
    && jsonError === ''
    && previewContext !== undefined
    && value !== undefined
    && !isFormulaCondition(value);
  const preview = useMemo(
    () => (previewable ? previewFilter(value, previewContext, wasmKernel) : null),
    [previewable, value, previewContext, wasmKernel],
  );

  const editLeaf = (root: ConditionNode, nodePath: NodePath, edit: RowEdit) => {
    const stored = nodeAt(root, nodePath);
    if (!stored) return;
    const index = leafIndexBefore(root, nodePath);
    const result = editRow(stored, rows[index], edit, kindOf);
    if (result.write === null) {
      if (result.draft) writeEntry(value, { rows: { ...rows, [index]: result.draft } });
      return;
    }
    const next = updateNodeAt(root, nodePath, result.write);
    const nextRows = remapRows(value, next, rows, { index, draft: result.draft });
    if (JSON.stringify(result.write) === JSON.stringify(stored)) {
      writeEntry(value, { rows: nextRows });
      return;
    }
    commit(next, { rows: nextRows });
  };

  const addTo = (root: ConditionNode | undefined, build: () => ConditionNode) => {
    const next = build();
    focusNewLeaf(root, next);
    commit(next);
  };

  const removeFrom = (root: ConditionNode, path: NodePath) => {
    const next = removeAt(root, path, place);
    const target = focusTargetAfterRemove(leafIndexBefore(root, path), conditionLeaves(next).length);
    pendingFocus.current = target === 'add' ? { kind: 'add' } : { kind: 'field', index: target };
    commit(next);
  };

  const renderLeaf = (root: ConditionNode, nodePath: NodePath, rowLabel: string) => {
    const stored = nodeAt(root, nodePath);
    if (!stored) return null;
    const index = leafIndexBefore(root, nodePath);
    return (
      <ConditionRow
        key={nodePath.join('.')}
        label={rowLabel}
        stored={stored}
        draft={rows[index]}
        fields={fields}
        kindOf={kindOf}
        disabled={disabled}
        onEdit={edit => editLeaf(root, nodePath, edit)}
        onRemove={place === 'branch' && !nodePath.length ? undefined : () => removeFrom(root, nodePath)}
      />
    );
  };

  const everyEventPlace = place === 'trigger' || place === 'hold_until';

  const renderBody = (): ReactNode => {
    if (kindOfValue.kind === 'empty') {
      return (
        <div className="studio-condition-empty">
          <p className="studio-help">{everyEventPlace ? 'Every event counts' : 'No condition yet.'}</p>
          <button
            type="button"
            className="studio-button"
            data-condition-add
            disabled={disabled}
            onClick={() => addTo(undefined, () => addCondition(undefined, []))}
          >
            <Plus size={14} aria-hidden="true" /> Add condition
          </button>
        </div>
      );
    }
    if (kindOfValue.kind === 'formula') {
      return (
        <div className="studio-condition-fallback" role="note">
          <p>This condition is currently a formula</p>
          <p className="studio-help">The conditions you build here are not in use until you replace the formula.</p>
          <div className="studio-condition-actions">
            <button
              type="button"
              className="studio-button"
              disabled={disabled}
              onClick={() => {
                const next = replacementConditions(memory);
                focusNewLeaf(value, next);
                commit(next);
              }}
            >
              Replace with conditions
            </button>
            {modesFor(place).includes('formula') && (
              <button type="button" className="studio-button" onClick={() => selectMode('formula')}>Edit formula</button>
            )}
          </div>
        </div>
      );
    }
    if (kindOfValue.kind === 'fallback') {
      return (
        <div className="studio-condition-fallback" role="note">
          <p>This condition has more detail than this view can show</p>
          <p className="studio-help">{describeCondition(value)}</p>
          <button
            type="button"
            className="studio-button"
            onClick={() => {
              pendingFocus.current = { kind: 'json' };
              selectMode('json');
            }}
          >
            Edit as JSON
          </button>
        </div>
      );
    }
    const root = value as ConditionNode;
    const isGroup = kindOfValue.shape === 'group';
    const children = isGroup ? (root.children as ConditionNode[]) : [];
    const notices = conditionLimitNotices(root);
    let groupOrdinal = 0;
    return (
      <>
        {isGroup && (
          <div className="studio-condition-lead">
            <span>{leadIn}</span>
            <CombinatorSelect
              label={`${label} combinator`}
              value={root.op as Combinator}
              disabled={disabled}
              onChange={next => commit(setCombinatorAt(root, [], next))}
            />
            <span>of these are true</span>
          </div>
        )}
        {!isGroup && <span className="studio-sr-only">{leadIn}</span>}
        {!isGroup && renderLeaf(root, [], conditionRowLabel(label, null, 1))}
        {children.map((child, index) => {
          if (isBuilderLeaf(child)) return renderLeaf(root, [index], conditionRowLabel(label, null, index + 1));
          groupOrdinal += 1;
          const ordinal = groupOrdinal;
          const groupPath: NodePath = [index];
          const groupRefusal = addRefusal(root, groupPath, 'condition');
          return (
            <div className="studio-condition-group" key={`group-${index}`} data-condition-group>
              <div className="studio-condition-lead">
                <CombinatorSelect
                  label={`${label} group ${ordinal} combinator`}
                  value={child.op as Combinator}
                  disabled={disabled}
                  onChange={next => commit(setCombinatorAt(root, groupPath, next))}
                />
                <span>of these are true</span>
                <button
                  type="button"
                  className="studio-icon-button"
                  aria-label={`Remove ${label} group ${ordinal}`}
                  disabled={disabled}
                  onClick={() => removeFrom(root, groupPath)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              {(child.children as ConditionNode[]).map((_, leafIndex) =>
                renderLeaf(root, [index, leafIndex], conditionRowLabel(label, ordinal, leafIndex + 1)),
              )}
              <button
                type="button"
                className="studio-button"
                disabled={disabled || groupRefusal !== null}
                onClick={() => addTo(root, () => addCondition(root, groupPath))}
              >
                <Plus size={14} aria-hidden="true" /> Add condition
              </button>
              {groupRefusal && <p className="studio-help" role="status">{ADD_REFUSAL_NOTES[groupRefusal]}</p>}
            </div>
          );
        })}
        {notices.map(note => (
          <p className="studio-help" role="status" key={note}>{note}</p>
        ))}
      </>
    );
  };

  const renderActions = () => {
    if (mode !== 'conditions' || kindOfValue.kind !== 'builder') return null;
    const root = value as ConditionNode;
    const isGroup = kindOfValue.shape === 'group';
    const refuseCondition = addRefusal(root, isGroup ? [] : null, 'condition');
    const refuseGroup = addRefusal(root, isGroup ? [] : null, 'group');
    return (
        <div className="studio-condition-actions">
          {place === 'branch' && !isGroup && <button type="button" className="studio-button"
            aria-label={`Remove ${conditionRowLabel(label, null, 1)}`} disabled={disabled}
            onClick={() => removeFrom(root, [])}>Remove condition</button>}
          <button
            type="button"
            className="studio-button"
            data-condition-add
            disabled={disabled || refuseCondition !== null}
            onClick={() => addTo(root, () => addCondition(root, []))}
          >
            <Plus size={14} aria-hidden="true" /> Add condition
          </button>
          <button
            type="button"
            className="studio-button"
            disabled={disabled || refuseGroup !== null || !(isGroup || isBuilderLeaf(root))}
            onClick={() => addTo(root, () => addGroup(root))}
          >
            <Plus size={14} aria-hidden="true" /> Add group
          </button>
        </div>
    );
  };

  const renderJson = (): ReactNode => {
    const view = conditionJsonView(value, entry, place);
    const shown = view.error || blocker;
    return (
      <>
        <textarea
          aria-label={`${label} JSON`}
          className="studio-textarea mono"
          data-condition-json
          rows={6}
          spellCheck={false}
          disabled={disabled}
          placeholder="{}"
          value={view.raw}
          onChange={event => {
            const result = applyConditionJsonEdit(event.target.value, view.formatted, place);
            if (result.ok) {
              commit(result.parsed, { json: result.entry });
              return;
            }
            writeEntry(value, { json: result.entry });
          }}
        />
        {shown && <p className="studio-help studio-condition-issue" role="alert" data-condition-issue>{shown}</p>}
      </>
    );
  };

  const renderFormula = (): ReactNode => (
    <ExpressionEditor
      label={`${label} formula`}
      value={formulaToShow(value, memory)}
      disabled={disabled}
      paths={expressionPaths}
      allowedIds={allowedIds}
      previewContext={previewContext !== null && typeof previewContext === 'object' ? (previewContext as Record<string, unknown>) : undefined}
      wasmKernel={wasmKernel}
      onChange={next => commit({ $expr: next })}
    />
  );

  const showBlocker = blocker !== '' && mode !== 'json' && rowIssues.length === 0;

  const controls = (
      <Disclosure openOnError summary={place === 'branch' ? 'For developers' : 'Condition settings'} open={mode !== 'conditions' || kindOfValue.kind === 'fallback' ? true : undefined}>
        <ModeMenu place={place} mode={mode} label={label} onSelect={selectMode} />
        {mode === 'conditions' && kindOfValue.kind === 'fallback' && renderBody()}
        {mode === 'json' && renderJson()}
        {mode === 'formula' && renderFormula()}
        {developerTools}
      </Disclosure>
  );
  return (
    <div className="studio-condition-builder" data-place={place} data-mode={mode} ref={rootRef}>
      {mode === 'conditions' && kindOfValue.kind !== 'fallback' && renderBody()}
      {showBlocker && <p className="studio-help studio-condition-issue" role="alert" data-condition-blocker>{blocker}</p>}
      {preview && (
        <p
          className={`studio-condition-preview${preview.ok ? (preview.matched ? ' is-true' : ' is-false') : ' is-error'}`}
          role="status"
        >
          {preview.ok ? (place === 'branch' ? (preview.matched ? 'The example takes the Yes path' : 'The example takes the No path') : preview.matched ? 'True for the test data' : 'False for the test data') : preview.error}
        </p>
      )}
      {renderActions()}
      {beforeControls}
      {controls}
    </div>
  );
}
