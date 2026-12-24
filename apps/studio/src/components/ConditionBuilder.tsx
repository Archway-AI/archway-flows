'use client';

import { Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatFilterLiteral, type CodeInputDraftEntry } from '../lib/code-input-draft';
import {
  ADD_REFUSAL_NOTES,
  CONDITION_LEAD_INS,
  CONDITION_LIMITS,
  COMBINATOR_LABELS,
  EMPTY_FIELD_NOTE,
  INCOMPLETE_FIELD_MESSAGE,
  MODE_LABELS,
  NUMBER_MESSAGE,
  OPERATOR_LABELS,
  VALUE_TYPE_LABELS,
  addCondition,
  addGroup,
  addRefusal,
  afterCommit,
  afterModeSwitch,
  applyConditionJsonEdit,
  choiceTypeFor,
  choicesToText,
  classifyCondition,
  clampChoicesText,
  clampPath,
  remapTypeHints,
  valueTypeForKind,
  conditionJsonView,
  conditionLeaves,
  conditionLimitNotices,
  conditionLocalError,
  conditionRowLabel,
  currentBuilderState,
  describeCondition,
  focusTargetAfterRemove,
  formulaToShow,
  hasIncompleteLeaf,
  initialBuilderState,
  isBuilderLeaf,
  isFieldPick,
  isFormulaCondition,
  isIncompleteLeaf,
  leafIndexBefore,
  modesFor,
  operatorChoicesFor,
  operatorKeyOf,
  parseChoices,
  parseNumberText,
  pathEditResult,
  removeAt,
  replacementConditions,
  setCombinatorAt,
  showsEmptyFieldNote,
  showsIgnoreCapitals,
  updateNodeAt,
  valueLimitFor,
  valueLimitNotice,
  valueWidgetFor,
  withChoices,
  withIgnoreCapitals,
  withOperator,
  withPath,
  withScalarValue,
  withValueType,
  type BuilderState,
  type Combinator,
  type ConditionField,
  type ConditionMode,
  type ConditionNode,
  type ConditionPlace,
  type FieldKind,
  type NodePath,
  type OperatorKey,
  type TypeHints,
  type ValueType,
} from '../lib/condition-builder';
import type { UpstreamPath } from '../lib/upstream-schema';
import { previewFilter, type BrowserWasmKernel } from '../lib/wasm-preview';
import { ExpressionEditor } from './ExpressionEditor';

export interface ConditionBuilderProps {
  place: ConditionPlace;
  label: string;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  fields?: readonly ConditionField[];
  draft?: CodeInputDraftEntry;
  onDraftChange?: (entry: CodeInputDraftEntry) => void;
  previewContext?: unknown;
  wasmKernel?: BrowserWasmKernel | null;
  expressionPaths?: readonly UpstreamPath[];
  allowedIds?: Iterable<string>;
  initialMode?: ConditionMode;
}

function useDraftText(canonical: string) {
  const [state, setState] = useState({ text: canonical, synced: canonical });
  const text = state.synced === canonical ? state.text : canonical;
  const update = (nextText: string, nextCanonical: string) => setState({ text: nextText, synced: nextCanonical });
  return [text, update] as const;
}

function NumberInput({
  label,
  value,
  disabled,
  nothing,
  onCommit,
}: {
  label: string;
  value: number | '';
  disabled?: boolean;
  nothing?: boolean;
  onCommit: (next: number | '') => void;
}) {
  const canonical = value === '' ? '' : String(value);
  const [text, update] = useDraftText(canonical);
  const parsed = parseNumberText(text);
  return (
    <span className="studio-condition-value">
      <input
        aria-label={label}
        className="studio-input"
        disabled={disabled}
        inputMode="decimal"
        placeholder={nothing ? 'Nothing (null)' : undefined}
        value={text}
        onChange={event => {
          const typed = event.target.value;
          const next = parseNumberText(typed);
          if (next === null) {
            update(typed, '');
            onCommit('');
            return;
          }
          update(typed, String(next));
          onCommit(next);
        }}
      />
      {parsed === null && !(nothing && text === '') && <span className="studio-help" role="alert">{NUMBER_MESSAGE}</span>}
    </span>
  );
}

function ChoicesInput({
  label,
  leaf,
  type,
  disabled,
  onCommit,
}: {
  label: string;
  leaf: ConditionNode;
  type: ValueType;
  disabled?: boolean;
  onCommit: (values: Array<string | number>) => void;
}) {
  const [text, update] = useDraftText(choicesToText(leaf.values));
  const parsed = parseChoices(text, type);
  return (
    <span className="studio-condition-value">
      <textarea
        aria-label={label}
        className="studio-textarea"
        disabled={disabled}
        rows={3}
        spellCheck={false}
        value={text}
        onChange={event => {
          const typed = clampChoicesText(event.target.value);
          const result = parseChoices(typed, type);
          const next: Array<string | number> = result.invalid || result.values.length === 0 ? [''] : result.values;
          update(typed, choicesToText(next));
          onCommit(next);
        }}
      />
      <span className="studio-help">One choice per line, up to {CONDITION_LIMITS.choices}.</span>
      {parsed.notice && <span className="studio-help" role="status">{parsed.notice}</span>}
      {parsed.invalid && <span className="studio-help" role="alert">Every choice must be a number.</span>}
      {!parsed.invalid && parsed.values.length === 0 && <span className="studio-help" role="alert">Add at least one choice.</span>}
    </span>
  );
}

function ValueEditor({
  label,
  leaf,
  kind,
  hint,
  disabled,
  onLeaf,
}: {
  label: string;
  leaf: ConditionNode;
  kind: FieldKind;
  hint?: ValueType;
  disabled?: boolean;
  onLeaf: (next: ConditionNode, hint?: ValueType) => void;
}) {
  const widget = valueWidgetFor(leaf, kind, hint);
  if (widget === 'none') return <span className="studio-condition-value" />;
  if (widget === 'choices') {
    return (
      <ChoicesInput
        label={`${label} choices`}
        leaf={leaf}
        type={choiceTypeFor(leaf, kind, hint)}
        disabled={disabled}
        onCommit={values => onLeaf(withChoices(leaf, values))}
      />
    );
  }
  if (widget === 'number') {
    return (
      <NumberInput
        label={`${label} value`}
        value={typeof leaf.value === 'number' ? leaf.value : ''}
        disabled={disabled}
        nothing={leaf.value === null}
        onCommit={next => onLeaf({ ...leaf, value: next }, 'number')}
      />
    );
  }
  if (widget === 'boolean') {
    return (
      <span className="studio-condition-value">
        <select
          aria-label={`${label} value`}
          className="studio-input"
          disabled={disabled}
          value={leaf.value === null ? 'null' : leaf.value === false ? 'false' : 'true'}
          onChange={event => onLeaf(withScalarValue(leaf, event.target.value === 'true'))}
        >
          {leaf.value === null && <option value="null">Nothing (null)</option>}
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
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
        onChange={event => onLeaf(withScalarValue(leaf, event.target.value))}
      />
      {notice && <span className="studio-help" role="status">{notice}</span>}
      {kind === 'list' && <span className="studio-help">Matches a whole entry of the list.</span>}
    </span>
  );
}

function PathInput({
  label,
  leaf,
  fields,
  disabled,
  onLeaf,
}: {
  label: string;
  leaf: ConditionNode;
  fields: readonly ConditionField[];
  disabled?: boolean;
  onLeaf: (next: ConditionNode) => void;
}) {
  const listId = useId();
  const edited = useRef(false);
  const path = String(leaf.path ?? '');
  const [notice, setNotice] = useState<{ text: string | null; synced: string }>({ text: null, synced: path });
  const shown = notice.synced === path ? notice.text : null;
  const kindOf = (candidate: string): FieldKind => fields.find(field => field.path === candidate)?.kind ?? 'unknown';
  return (
    <span className="studio-condition-value">
      <input
        aria-label={`${label} field`}
        className="studio-input mono"
        data-condition-field
        disabled={disabled}
        list={fields.length > 0 ? listId : undefined}
        maxLength={CONDITION_LIMITS.pathLength}
        placeholder="Choose a field"
        spellCheck={false}
        value={path}
        onChange={event => {
          const clamped = clampPath(event.target.value);
          const inputType = (event.nativeEvent as { inputType?: string }).inputType;
          const picked = isFieldPick(inputType);
          edited.current = !picked;
          setNotice({ text: clamped.notice, synced: clamped.path });
          onLeaf(pathEditResult(leaf, clamped.path, kindOf(clamped.path), picked));
        }}
        onBlur={() => {
          if (!edited.current) return;
          edited.current = false;
          const next = withPath(leaf, path, kindOf(path));
          if (JSON.stringify(next) !== JSON.stringify(leaf)) onLeaf(next);
        }}
      />
      {fields.length > 0 && (
        <datalist id={listId}>
          {fields.map(field => (
            <option key={field.path} value={field.path}>{field.label}</option>
          ))}
        </datalist>
      )}
      {shown && <span className="studio-help" role="status">{shown}</span>}
    </span>
  );
}

function ConditionRow({
  label,
  leaf,
  fields,
  hint,
  disabled,
  onLeaf,
  onRemove,
}: {
  label: string;
  leaf: ConditionNode;
  fields: readonly ConditionField[];
  hint?: ValueType;
  disabled?: boolean;
  onLeaf: (next: ConditionNode, hint?: ValueType) => void;
  onRemove: () => void;
}) {
  const path = String(leaf.path ?? '');
  const known = fields.find(field => field.path === path);
  const kind: FieldKind = known?.kind ?? 'unknown';
  const current = operatorKeyOf(leaf);
  const operators = operatorChoicesFor(kind, current);
  const op = String(leaf.op);
  const showsTypeMenu = kind === 'unknown' && (op === 'eq' || op === 'neq' || op === 'in' || op === 'not_in');
  const typeOptions: readonly ValueType[] = op === 'in' || op === 'not_in' ? ['text', 'number'] : ['text', 'number', 'boolean'];
  return (
    <div className="studio-condition-box" data-condition-leaf>
      <div className="studio-condition-field-row">
        <PathInput label={label} leaf={leaf} fields={fields} disabled={disabled} onLeaf={onLeaf} />
        <button type="button" className="studio-icon-button" aria-label={`Remove ${label}`} disabled={disabled} onClick={onRemove}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {isIncompleteLeaf(leaf) && <p className="studio-help" role="alert">{INCOMPLETE_FIELD_MESSAGE}</p>}
      <div className={`studio-condition-value-row${showsTypeMenu ? ' has-type' : ''}`}>
        <select
          aria-label={`${label} operator`}
          className="studio-input"
          disabled={disabled}
          value={current}
          onChange={event => onLeaf(withOperator(leaf, event.target.value as OperatorKey, kind))}
        >
          {operators.map(key => (
            <option key={key} value={key}>{OPERATOR_LABELS[key]}</option>
          ))}
        </select>
        <ValueEditor label={label} leaf={leaf} kind={kind} hint={hint} disabled={disabled} onLeaf={onLeaf} />
        {showsTypeMenu && (
          <select
            aria-label={`${label} value type`}
            className="studio-input"
            disabled={disabled}
            value={valueTypeForKind(leaf, kind, hint)}
            onChange={event => onLeaf(withValueType(leaf, event.target.value as ValueType), event.target.value as ValueType)}
          >
            {typeOptions.map(type => (
              <option key={type} value={type}>{VALUE_TYPE_LABELS[type]}</option>
            ))}
          </select>
        )}
      </div>
      {showsIgnoreCapitals(leaf) && (
        <label className="studio-checkbox-row">
          <input
            type="checkbox"
            disabled={disabled}
            checked={leaf.caseInsensitive === true}
            onChange={event => onLeaf(withIgnoreCapitals(leaf, event.target.checked))}
          />
          <span>Ignore capitals</span>
        </label>
      )}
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
    <select
      aria-label={label}
      className="studio-input studio-condition-combinator"
      disabled={disabled}
      value={value}
      onChange={event => onChange(event.target.value as Combinator)}
    >
      {(['and', 'or'] as const).map(key => (
        <option key={key} value={key}>{COMBINATOR_LABELS[key]}</option>
      ))}
    </select>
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
  const [stored, setStored] = useState<BuilderState>(() => initialBuilderState(place, value, initialMode));
  const state = currentBuilderState(stored, place, value);
  const { mode, memory } = state;
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number | 'add' | null>(null);
  const activeDraft = memory.json ?? draft;
  const leadIn = CONDITION_LEAD_INS[place];
  const kindOfValue = classifyCondition(value);

  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const container = rootRef.current;
    if (!container) return;
    if (target === 'add') container.querySelector<HTMLElement>('[data-condition-add]')?.focus();
    else container.querySelectorAll<HTMLElement>('[data-condition-field]')[target]?.focus();
  });

  const selectMode = (next: ConditionMode) => setStored(afterModeSwitch(state, next, value));

  const jsonError = conditionJsonView(value, activeDraft, place).error;
  const previewable = mode !== 'formula'
    && jsonError === ''
    && previewContext !== undefined
    && value !== undefined
    && !isFormulaCondition(value)
    && !hasIncompleteLeaf(value);
  const preview = useMemo(
    () => (previewable ? previewFilter(value, previewContext, wasmKernel) : null),
    [previewable, value, previewContext, wasmKernel],
  );

  const commit = (next: unknown, entry?: CodeInputDraftEntry, set?: { index: number; type: ValueType }) => {
    const formatted = formatFilterLiteral(next, place === 'trigger');
    const hints: TypeHints = entry ? {} : remapTypeHints(value, next, state.hints, set);
    const error = classifyCondition(next).kind === 'builder' ? conditionLocalError(next, fields, hints) : '';
    const settled = entry ?? { raw: formatted, syncedFrom: formatted, error };
    setStored(afterCommit(state, next, settled, hints));
    onDraftChange?.(settled);
    onChange(next);
  };

  const removeFrom = (root: ConditionNode, path: NodePath) => {
    const next = removeAt(root, path, place);
    pendingFocus.current = focusTargetAfterRemove(leafIndexBefore(root, path), conditionLeaves(next).length);
    commit(next);
  };

  const renderLeaf = (leaf: ConditionNode, path: NodePath, root: ConditionNode, rowLabel: string) => {
    const index = leafIndexBefore(root, path);
    return (
    <ConditionRow
      key={path.join('.')}
      label={rowLabel}
      leaf={leaf}
      fields={fields}
      hint={state.hints[index]}
      disabled={disabled}
      onLeaf={(next, type) => commit(isBuilderLeaf(root) ? next : updateNodeAt(root, path, next), undefined, type ? { index, type } : undefined)}
      onRemove={() => removeFrom(root, path)}
    />
    );
  };

  const renderBody = (): ReactNode => {
    if (kindOfValue.kind === 'empty') {
      return (
        <div className="studio-condition-empty">
          <p className="studio-help">{place === 'trigger' ? 'Start on every event.' : 'No condition yet.'}</p>
          <button
            type="button"
            className="studio-button"
            data-condition-add
            disabled={disabled}
            onClick={() => commit(addCondition(undefined, []))}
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
              onClick={() => commit(replacementConditions(memory))}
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
          <button type="button" className="studio-button" onClick={() => selectMode('json')}>Edit as JSON</button>
        </div>
      );
    }
    const root = value as ConditionNode;
    const isGroup = kindOfValue.shape === 'group';
    const children = isGroup ? (root.children as ConditionNode[]) : [];
    const refuseCondition = addRefusal(root, isGroup ? [] : null, 'condition');
    const refuseGroup = addRefusal(root, isGroup ? [] : null, 'group');
    const notices = conditionLimitNotices(root);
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
        {!isGroup && renderLeaf(root, [], root, conditionRowLabel(label, null, 1))}
        {children.map((child, index) => {
          if (isBuilderLeaf(child)) return renderLeaf(child, [index], root, conditionRowLabel(label, null, index + 1));
          const groupPath: NodePath = [index];
          const groupRefusal = addRefusal(root, groupPath, 'condition');
          return (
            <div className="studio-condition-group" key={`group-${index}`} data-condition-group>
              <div className="studio-condition-lead">
                <CombinatorSelect
                  label={`${label} group ${index + 1} combinator`}
                  value={child.op as Combinator}
                  disabled={disabled}
                  onChange={next => commit(setCombinatorAt(root, groupPath, next))}
                />
                <span>of these are true</span>
                <button
                  type="button"
                  className="studio-icon-button"
                  aria-label={`Remove ${label} group ${index + 1}`}
                  disabled={disabled}
                  onClick={() => removeFrom(root, groupPath)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              {(child.children as ConditionNode[]).map((leaf, leafIndex) => {
                const leafPath: NodePath = [index, leafIndex];
                const flatIndex = leafIndexBefore(root, leafPath);
                return (
                  <ConditionRow
                    key={leafPath.join('.')}
                    label={conditionRowLabel(label, index + 1, leafIndex + 1)}
                    leaf={leaf}
                    fields={fields}
                    hint={state.hints[flatIndex]}
                    disabled={disabled}
                    onLeaf={(next, type) => commit(updateNodeAt(root, leafPath, next), undefined, type ? { index: flatIndex, type } : undefined)}
                    onRemove={() => removeFrom(root, leafPath)}
                  />
                );
              })}
              <button
                type="button"
                className="studio-button"
                disabled={disabled || groupRefusal !== null}
                onClick={() => commit(addCondition(root, groupPath))}
              >
                <Plus size={14} aria-hidden="true" /> Add condition
              </button>
              {groupRefusal && <p className="studio-help" role="status">{ADD_REFUSAL_NOTES[groupRefusal]}</p>}
            </div>
          );
        })}
        <div className="studio-condition-actions">
          <button
            type="button"
            className="studio-button"
            data-condition-add
            disabled={disabled || refuseCondition !== null}
            onClick={() => commit(addCondition(root, []))}
          >
            <Plus size={14} aria-hidden="true" /> Add condition
          </button>
          <button
            type="button"
            className="studio-button"
            disabled={disabled || refuseGroup !== null || !(isGroup || isBuilderLeaf(root))}
            onClick={() => commit(addGroup(root))}
          >
            <Plus size={14} aria-hidden="true" /> Add group
          </button>
        </div>
        {notices.map(note => (
          <p className="studio-help" role="status" key={note}>{note}</p>
        ))}
      </>
    );
  };

  const renderJson = (): ReactNode => {
    const view = conditionJsonView(value, activeDraft, place);
    return (
      <>
        <textarea
          aria-label={`${label} JSON`}
          className="studio-textarea mono"
          rows={6}
          spellCheck={false}
          disabled={disabled}
          placeholder="{}"
          value={view.raw}
          onChange={event => {
            const result = applyConditionJsonEdit(event.target.value, view.formatted, place);
            if (result.ok) {
              commit(result.parsed, result.entry);
              return;
            }
            setStored({ ...state, memory: { ...memory, json: result.entry } });
            onDraftChange?.(result.entry);
          }}
        />
        {view.error && <p className="studio-help" role="alert">{view.error}</p>}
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

  const showLeadIn = mode === 'conditions' && kindOfValue.kind === 'builder' && kindOfValue.shape === 'leaf';

  return (
    <div className="studio-condition-builder" data-place={place} data-mode={mode} ref={rootRef}>
      <ModeMenu place={place} mode={mode} label={label} onSelect={selectMode} />
      {showLeadIn && <p className="studio-condition-leadin">{leadIn}</p>}
      {mode === 'conditions' && renderBody()}
      {mode === 'json' && renderJson()}
      {mode === 'formula' && renderFormula()}
      {preview && (
        <p
          className={`studio-condition-preview${preview.ok ? (preview.matched ? ' is-true' : ' is-false') : ' is-error'}`}
          role="status"
        >
          {preview.ok ? (preview.matched ? 'True for the test data' : 'False for the test data') : preview.error}
        </p>
      )}
    </div>
  );
}
