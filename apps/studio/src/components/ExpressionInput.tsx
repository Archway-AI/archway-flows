'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  applyExpressionSuggestion,
  compileTemplateToFlowValue,
  decompileFlowValueToTemplate,
  encodeKernelStringLiteral,
  filterExpressionSuggestions,
  findActiveExpressionToken,
  shouldAutoOpenExpressionToken,
  validateKernelExprSyntax,
  type ExpressionInputMode,
  type ExpressionSuggestion,
} from '../lib/expression-autocomplete';

export interface ExpressionInputProps {
  value: string;
  onChange: (value: string) => void;
  suggestions: readonly ExpressionSuggestion[];
  mode: ExpressionInputMode;
  multiline?: boolean;
  rows?: number;
  disabled?: boolean;
  placeholder?: string;
  id?: string;
  className?: string;
  ariaLabel: string;
  ariaDescribedBy?: string;
  ariaInvalid?: boolean;
  dataAttribute?: string;
}

const MAX_VISIBLE_SUGGESTIONS = 30;

export function ExpressionInput({
  value,
  onChange,
  suggestions,
  mode,
  multiline = false,
  rows = 3,
  disabled = false,
  placeholder,
  id,
  className,
  ariaLabel,
  ariaDescribedBy,
  ariaInvalid,
  dataAttribute,
}: ExpressionInputProps) {
  const listboxId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [cursorPos, setCursorPos] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [manualAnchor, setManualAnchor] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [keyboardNavTick, setKeyboardNavTick] = useState(0);

  const clampedCursor = Math.max(0, Math.min(cursorPos, value.length));
  const activeToken = useMemo(
    () =>
      findActiveExpressionToken(value, clampedCursor, mode, {
        manual: open && manualAnchor !== null,
        manualAnchor,
      }),
    [value, clampedCursor, mode, open, manualAnchor],
  );

  const filtered = useMemo(() => {
    if (!open || !activeToken || mode === 'literal') return [];
    return filterExpressionSuggestions(suggestions, activeToken.query).slice(0, MAX_VISIBLE_SUGGESTIONS);
  }, [open, activeToken, suggestions, mode]);

  const isOpen = open && !disabled && mode !== 'literal' && activeToken !== null && filtered.length > 0;
  const boundedIndex = filtered.length > 0 ? Math.max(0, Math.min(activeIndex, filtered.length - 1)) : -1;
  const activeOptionId = isOpen && boundedIndex >= 0 ? `${listboxId}-opt-${boundedIndex}` : undefined;

  useEffect(() => {
    if (mode === 'literal') {
      setOpen(false);
      setManualAnchor(null);
    }
  }, [mode]);

  useEffect(() => {
    if (!isOpen || boundedIndex < 0 || keyboardNavTick === 0) return;
    optionRefs.current[boundedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [isOpen, boundedIndex, keyboardNavTick]);

  const currentField = (): HTMLInputElement | HTMLTextAreaElement | null =>
    multiline ? textareaRef.current : inputRef.current;

  const readCursor = (element: HTMLInputElement | HTMLTextAreaElement | null, fallback: number): number =>
    element && typeof element.selectionStart === 'number' ? element.selectionStart : fallback;

  const readChangeCursor = (
    element: HTMLInputElement | HTMLTextAreaElement,
    previousValue: string,
    nextValue: string,
  ): number => {
    const raw = typeof element.selectionStart === 'number' ? element.selectionStart : nextValue.length;
    return nextValue.length > previousValue.length && raw === 0 ? nextValue.length : raw;
  };

  const applySelection = (suggestion: ExpressionSuggestion) => {
    if (disabled || !activeToken) return;
    const applied = applyExpressionSuggestion(value, activeToken, suggestion, mode);
    onChange(applied.value);
    setCursorPos(applied.cursor);
    setOpen(false);
    setManualAnchor(null);
    setActiveIndex(0);
    window.requestAnimationFrame(() => {
      const el = currentField();
      if (!el) return;
      el.focus();
      try {
        el.setSelectionRange(applied.cursor, applied.cursor);
      } catch {
        return;
      }
    });
  };

  const handleValueChange = (nextValue: string, nextCursor: number) => {
    onChange(nextValue);
    setCursorPos(nextCursor);
    if (mode === 'literal') {
      setOpen(false);
      setManualAnchor(null);
      return;
    }

    let nextAnchor = manualAnchor;
    if (nextAnchor !== null && nextCursor < nextAnchor) {
      nextAnchor = null;
      setManualAnchor(null);
    }

    const token = findActiveExpressionToken(nextValue, nextCursor, mode, {
      manual: open && nextAnchor !== null,
      manualAnchor: nextAnchor,
    });

    if (token?.insideBraces && nextAnchor !== null) {
      nextAnchor = null;
      setManualAnchor(null);
    }

    if (nextAnchor !== null && token && !token.insideBraces) {
      setOpen(true);
      setActiveIndex(0);
    } else if (shouldAutoOpenExpressionToken(token, mode, suggestions)) {
      setOpen(true);
      setActiveIndex(0);
    } else if (!token) {
      setOpen(false);
      setManualAnchor(null);
    } else if (mode === 'expr' && !token.query) {
      setOpen(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (disabled || mode === 'literal') return;
    if (event.ctrlKey && !event.altKey && (event.code === 'Space' || event.key === ' ')) {
      event.preventDefault();
      const nextCursor = readCursor(event.currentTarget, value.length);
      setCursorPos(nextCursor);
      const token = findActiveExpressionToken(value, nextCursor, mode);
      if (token) {
        setManualAnchor(null);
        setOpen(true);
        setActiveIndex(0);
      } else if (mode === 'template') {
        setManualAnchor(nextCursor);
        setOpen(true);
        setActiveIndex(0);
      }
      return;
    }

    if (!isOpen) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(index => (index + 1) % filtered.length);
      setKeyboardNavTick(tick => tick + 1);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(index => (index - 1 + filtered.length) % filtered.length);
      setKeyboardNavTick(tick => tick + 1);
      return;
    }

    if (event.key === 'Enter' || event.key === 'Tab') {
      const selected = filtered[boundedIndex];
      if (selected) {
        event.preventDefault();
        applySelection(selected);
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setManualAnchor(null);
      setActiveIndex(0);
    }
  };

  const syncCursor = (element: HTMLInputElement | HTMLTextAreaElement) => {
    const nextCursor = readCursor(element, value.length);
    setCursorPos(nextCursor);
    if (open) {
      const anchor = manualAnchor !== null && nextCursor >= manualAnchor ? manualAnchor : null;
      if (anchor !== manualAnchor) setManualAnchor(anchor);
      const token = findActiveExpressionToken(value, nextCursor, mode, {
        manual: anchor !== null,
        manualAnchor: anchor,
      });
      if (!token) {
        setOpen(false);
        setManualAnchor(null);
      }
    }
  };

  optionRefs.current.length = filtered.length;

  const commonProps = {
    id,
    role: mode === 'literal' ? undefined : ('combobox' as const),
    'aria-label': ariaLabel,
    'aria-expanded': mode === 'literal' ? undefined : isOpen,
    'aria-autocomplete': mode === 'literal' ? undefined : ('list' as const),
    'aria-controls': isOpen ? listboxId : undefined,
    'aria-activedescendant': activeOptionId,
    'aria-describedby': ariaDescribedBy,
    'aria-invalid': ariaInvalid,
    'data-expression-input': dataAttribute ?? mode,
    disabled,
    placeholder,
    spellCheck: false,
    value,
    onKeyDown: handleKeyDown,
    onClick: (event: React.MouseEvent<HTMLInputElement | HTMLTextAreaElement>) => syncCursor(event.currentTarget),
    onSelect: (event: React.SyntheticEvent<HTMLInputElement | HTMLTextAreaElement>) => syncCursor(event.currentTarget),
    onBlur: (event: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (wrapperRef.current?.contains(event.relatedTarget as Node | null)) return;
      setOpen(false);
      setManualAnchor(null);
    },
  };

  return (
    <div ref={wrapperRef} className="studio-expr-input-wrap">
      {multiline ? (
        <textarea
          ref={textareaRef}
          {...commonProps}
          rows={rows}
          className={className ?? 'studio-textarea mono'}
          onChange={event => {
            const nextValue = event.target.value;
            const nextCursor = readChangeCursor(event.target, value, nextValue);
            handleValueChange(nextValue, nextCursor);
          }}
        />
      ) : (
        <input
          ref={inputRef}
          type="text"
          {...commonProps}
          className={className ?? 'studio-input mono'}
          onChange={event => {
            const nextValue = event.target.value;
            const nextCursor = readChangeCursor(event.target, value, nextValue);
            handleValueChange(nextValue, nextCursor);
          }}
        />
      )}

      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          className="studio-expr-popover"
          aria-label={`${ariaLabel} suggestions`}
        >
          {filtered.map((item, index) => {
            const selected = index === boundedIndex;
            return (
              <button
                key={`${item.source}:${item.path}`}
                ref={el => {
                  optionRefs.current[index] = el;
                }}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                aria-selected={selected}
                className={`studio-expr-option${selected ? ' is-active' : ''}`}
                onMouseDown={event => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => applySelection(item)}
              >
                <span className="studio-expr-option-main">
                  <code className="studio-expr-option-path mono">{item.path}</code>
                  <span className="studio-expr-option-meta">
                    <span className={`studio-expr-badge is-${item.source}`}>{item.source}</span>
                    {item.type && item.source !== 'fn' && (
                      <span className="studio-expr-type mono">{item.type}</span>
                    )}
                  </span>
                </span>
                {(item.preview !== undefined || item.detail) && (
                  <span className="studio-expr-option-sub">
                    {item.preview !== undefined ? (
                      <span className="studio-expr-preview mono">{item.preview}</span>
                    ) : (
                      <span className="studio-expr-detail">{item.detail}</span>
                    )}
                    {item.source === 'step' && item.sourceLabel && (
                      <span className="studio-expr-source-name">{item.sourceLabel}</span>
                    )}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function readExprString(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 1 && typeof record.$expr === 'string' ? record.$expr : undefined;
}

function serializeFlowValueSig(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function deriveInitialAuthoringMode(value: unknown): ExpressionInputMode {
  if (readExprString(value) !== undefined) return 'expr';
  if (typeof value === 'string' && value.includes('{{')) return 'literal';
  return 'template';
}

export interface TemplateExpressionFieldProps {
  readonly fieldKey: string;
  readonly label: string;
  readonly ariaLabel: string;
  readonly exprAriaLabel?: string;
  readonly value: unknown;
  readonly onChange: (nextValue: string | { readonly $expr: string } | undefined) => void;
  readonly suggestions: readonly ExpressionSuggestion[];
  readonly emptyValue?: '' | undefined;
  readonly defaultExprSeed?: string;
  readonly multiline?: boolean;
  readonly rows?: number;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly exprPlaceholder?: string;
  readonly literalPlaceholder?: string;
  readonly helpText?: string;
  readonly required?: boolean;
  readonly dataAttribute?: string;
}

interface ModeDrafts {
  exprDraft?: string;
  templateDraft?: string;
  templateDraftDirty?: boolean;
  literalDraft?: string;
  literalSeededFromExpr?: {
    readonly literalText: string;
    readonly expr: string;
  };
}

const AUTHORING_MODE_OPTIONS: ReadonlyArray<{
  readonly id: ExpressionInputMode;
  readonly label: string;
  readonly title: string;
}> = [
  { id: 'template', label: 'Template', title: 'Compile {{ ... }} placeholders into executable $expr' },
  { id: 'expr', label: '$expr', title: 'Write raw kernel expression syntax' },
  { id: 'literal', label: 'Literal', title: 'Save plain text verbatim without interpolation' },
];

/**
 * Authoring control for expression-bearing string fields (HTTP URL/body, LLM/Agent
 * instructions, Connect tool string arguments). Compiles `Template` `{{ ... }}`
 * inputs into validated `{ $expr }` values that the simulator and worker actually
 * evaluate, preserves expressions losslessly across `Template` / `$expr` / `Literal`
 * mode switches, and surfaces inline syntax feedback instead of saving broken placeholders.
 */
export function TemplateExpressionField({
  fieldKey,
  label,
  ariaLabel,
  exprAriaLabel,
  value,
  onChange,
  suggestions,
  emptyValue = '',
  defaultExprSeed = '',
  multiline = false,
  rows = 3,
  disabled = false,
  placeholder,
  exprPlaceholder,
  literalPlaceholder,
  helpText,
  required = false,
  dataAttribute,
}: TemplateExpressionFieldProps) {
  const hintId = useId();
  const [trackedKey, setTrackedKey] = useState(fieldKey);
  const [syncedValueSig, setSyncedValueSig] = useState(() => serializeFlowValueSig(value));
  const [mode, setMode] = useState<ExpressionInputMode>(() => deriveInitialAuthoringMode(value));
  const [draft, setDraft] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ModeDrafts>({});

  const valueSig = serializeFlowValueSig(value);

  if (trackedKey !== fieldKey) {
    setTrackedKey(fieldKey);
    setSyncedValueSig(valueSig);
    setMode(deriveInitialAuthoringMode(value));
    setDraft(null);
    setDraftError(null);
    setDrafts({});
  } else if (valueSig !== syncedValueSig) {
    // External update (e.g. Undo/Redo or outside mutation): clear stale drafts and reconcile mode.
    setSyncedValueSig(valueSig);
    if (draft !== null) setDraft(null);
    if (draftError !== null) setDraftError(null);
    setDrafts({});
    const incomingExpr = readExprString(value);
    if (incomingExpr !== undefined) {
      if (mode === 'literal') {
        setMode('expr');
      } else if (mode === 'template') {
        const decompiled = decompileFlowValueToTemplate(value);
        if (!decompiled.lossless) {
          setMode('expr');
        }
      }
    } else if (typeof value === 'string' && mode === 'expr') {
      setMode(value.includes('{{') ? 'literal' : 'template');
    }
  }

  const exprVal = readExprString(value);
  const decompiled = useMemo(
    () => (mode === 'template' ? decompileFlowValueToTemplate(value) : null),
    [mode, value],
  );

  const displayedText = (() => {
    if (draft !== null) return draft;
    if (mode === 'expr') return exprVal ?? (typeof value === 'string' ? value : '');
    if (mode === 'literal') return typeof value === 'string' ? value : decompileFlowValueToTemplate(value).template;
    return decompiled ? decompiled.template : typeof value === 'string' ? value : '';
  })();

  const exprSyntaxError = useMemo(() => {
    if (mode !== 'expr' || !displayedText.trim()) return null;
    const check = validateKernelExprSyntax(displayedText);
    return check.ok ? null : check.error;
  }, [mode, displayedText]);

  const activeError = mode === 'template' ? draftError : exprSyntaxError;

  const commit = (nextVal: string | { readonly $expr: string } | undefined) => {
    setSyncedValueSig(serializeFlowValueSig(nextVal));
    onChange(nextVal);
  };

  const handleInputChange = (nextText: string) => {
    if (mode === 'literal') {
      setDrafts(prev => ({
        ...prev,
        literalDraft: nextText,
        literalSeededFromExpr: undefined,
        exprDraft: undefined,
        templateDraft: undefined,
        templateDraftDirty: false,
      }));
      setDraft(null);
      setDraftError(null);
      commit(nextText === '' ? emptyValue : nextText);
      return;
    }

    if (mode === 'expr') {
      setDrafts(prev => ({
        ...prev,
        exprDraft: nextText,
        templateDraft: undefined,
        templateDraftDirty: false,
        literalSeededFromExpr: undefined,
      }));
      setDraft(null);
      setDraftError(null);
      commit({ $expr: nextText });
      return;
    }

    // mode === 'template'
    if (nextText === '') {
      setDrafts(prev => ({
        ...prev,
        templateDraft: '',
        templateDraftDirty: false,
        exprDraft: undefined,
        literalSeededFromExpr: undefined,
      }));
      setDraft(null);
      setDraftError(null);
      commit(emptyValue);
      return;
    }

    const compiled = compileTemplateToFlowValue(nextText);
    if (!compiled.ok) {
      setDrafts(prev => ({
        ...prev,
        templateDraft: nextText,
        templateDraftDirty: true,
        literalSeededFromExpr: undefined,
      }));
      setDraft(nextText);
      setDraftError(compiled.error);
      return;
    }

    setDrafts(prev => ({
      ...prev,
      templateDraft: nextText,
      templateDraftDirty: false,
      exprDraft: compiled.compiledExpr,
      literalSeededFromExpr: undefined,
    }));
    setDraft(null);
    setDraftError(null);
    commit(compiled.value);
  };

  const handleSwitchMode = (targetMode: ExpressionInputMode) => {
    if (disabled || targetMode === mode) return;

    if (targetMode === 'template') {
      setMode('template');
      if (drafts.templateDraftDirty && drafts.templateDraft !== undefined) {
        const preserved = drafts.templateDraft;
        const compiled = compileTemplateToFlowValue(preserved);
        if (compiled.ok) {
          setDraft(null);
          setDraftError(null);
          setDrafts(prev => ({
            ...prev,
            templateDraft: preserved,
            templateDraftDirty: false,
            literalSeededFromExpr: undefined,
            ...(compiled.compiledExpr !== undefined ? { exprDraft: compiled.compiledExpr } : {}),
          }));
          commit(compiled.value);
        } else {
          setDraft(preserved);
          setDraftError(compiled.error);
          if (mode === 'literal') {
            if (
              drafts.literalSeededFromExpr &&
              displayedText === drafts.literalSeededFromExpr.literalText
            ) {
              const restoredExpr = drafts.literalSeededFromExpr.expr;
              setDrafts(prev => ({ ...prev, exprDraft: restoredExpr, literalSeededFromExpr: undefined }));
              commit({ $expr: restoredExpr });
            } else if (drafts.exprDraft !== undefined && exprVal === undefined) {
              setDrafts(prev => ({ ...prev, literalSeededFromExpr: undefined }));
              commit({ $expr: drafts.exprDraft });
            }
          }
        }
        return;
      }

      if (mode === 'expr') {
        if (exprVal !== undefined) {
          const dec = decompileFlowValueToTemplate(value);
          if (dec.lossless) {
            setDraft(null);
            setDraftError(null);
            setDrafts(prev => ({ ...prev, templateDraft: dec.template, templateDraftDirty: false }));
          } else {
            setDraft(dec.template);
            setDraftError('Complex expression kept as-is; edit to recompile or switch back to $expr.');
          }
        } else {
          setDraft(null);
          setDraftError(null);
        }
        return;
      }

      // literal -> template
      const candidate = typeof value === 'string' ? value : (drafts.templateDraft ?? '');
      if (candidate === '') {
        setDrafts(prev => ({
          ...prev,
          templateDraft: '',
          templateDraftDirty: false,
          literalSeededFromExpr: undefined,
        }));
        setDraft(null);
        setDraftError(null);
        commit(emptyValue);
        return;
      }
      const compiled = compileTemplateToFlowValue(candidate);
      if (compiled.ok) {
        setDrafts(prev => ({
          ...prev,
          templateDraft: candidate,
          templateDraftDirty: false,
          literalSeededFromExpr: undefined,
          ...(compiled.compiledExpr !== undefined ? { exprDraft: compiled.compiledExpr } : {}),
        }));
        setDraft(null);
        setDraftError(null);
        commit(compiled.value);
      } else {
        setDrafts(prev => ({
          ...prev,
          templateDraft: candidate,
          templateDraftDirty: true,
          literalSeededFromExpr: undefined,
        }));
        setDraft(candidate);
        setDraftError(compiled.error);
      }
      return;
    }

    if (targetMode === 'expr') {
      setMode('expr');
      setDraft(null);
      setDraftError(null);
      if (exprVal !== undefined) {
        return;
      }
      if (
        mode === 'literal' &&
        drafts.literalSeededFromExpr &&
        displayedText === drafts.literalSeededFromExpr.literalText
      ) {
        const restoredExpr = drafts.literalSeededFromExpr.expr;
        setDrafts(prev => ({ ...prev, exprDraft: restoredExpr, literalSeededFromExpr: undefined }));
        commit({ $expr: restoredExpr });
        return;
      }
      if (mode === 'literal' && drafts.exprDraft !== undefined) {
        commit({ $expr: drafts.exprDraft });
        return;
      }
      const sourceText = draft ?? displayedText;
      if (sourceText) {
        const compiled = compileTemplateToFlowValue(sourceText);
        if (compiled.ok && compiled.compiledExpr !== undefined) {
          setDrafts(prev => ({ ...prev, exprDraft: compiled.compiledExpr }));
          commit({ $expr: compiled.compiledExpr });
          return;
        }
        if (validateKernelExprSyntax(sourceText).ok) {
          const trimmed = sourceText.trim();
          setDrafts(prev => ({ ...prev, exprDraft: trimmed }));
          commit({ $expr: trimmed });
          return;
        }
        const encodedLiteral = encodeKernelStringLiteral(sourceText);
        setDrafts(prev => ({ ...prev, exprDraft: encodedLiteral }));
        commit({ $expr: encodedLiteral });
        return;
      }
      const seed = drafts.exprDraft ?? defaultExprSeed;
      commit({ $expr: seed });
      return;
    }

    // targetMode === 'literal'
    setMode('literal');
    setDraft(null);
    setDraftError(null);
    if (draft !== null) {
      setDrafts(prev => ({ ...prev, literalDraft: draft, templateDraftDirty: false, literalSeededFromExpr: undefined }));
      commit(draft === '' ? emptyValue : draft);
      return;
    }
    if (typeof value === 'string') {
      return;
    }
    if (drafts.literalDraft !== undefined) {
      const preserved = drafts.literalDraft;
      if (exprVal !== undefined) {
        setDrafts(prev => ({ ...prev, exprDraft: exprVal }));
      }
      commit(preserved === '' ? emptyValue : preserved);
      return;
    }
    if (exprVal !== undefined) {
      const dec = decompileFlowValueToTemplate(value);
      const seeded = dec.template || exprVal;
      setDrafts(prev => ({
        ...prev,
        literalSeededFromExpr: { literalText: seeded, expr: exprVal },
      }));
      commit(seeded === '' ? emptyValue : seeded);
      return;
    }
    commit(emptyValue);
  };

  const resolvedAriaLabel = mode === 'expr' && exprAriaLabel ? exprAriaLabel : ariaLabel;
  const resolvedPlaceholder =
    mode === 'expr'
      ? exprPlaceholder ?? placeholder
      : mode === 'literal'
        ? literalPlaceholder ?? placeholder
        : placeholder;

  return (
    <div
      className="studio-field"
      data-authoring-mode={mode}
      data-compiled-expr={exprVal}
    >
      <div className="studio-field-heading">
        <span className="studio-field-label">
          {label}
          {required && <span className="studio-sr-only"> required</span>}
        </span>
        {!disabled && (
          <div className="studio-segmented studio-expr-mode-group" role="group" aria-label={`${label} mode`}>
            {AUTHORING_MODE_OPTIONS.map(option => (
              <button
                key={option.id}
                type="button"
                className="studio-segment-btn"
                aria-pressed={mode === option.id}
                title={option.title}
                onClick={() => handleSwitchMode(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {helpText && <p className="studio-help">{helpText}</p>}
      <ExpressionInput
        ariaLabel={resolvedAriaLabel}
        ariaDescribedBy={activeError ? hintId : undefined}
        ariaInvalid={Boolean(activeError)}
        mode={mode}
        multiline={multiline}
        rows={rows}
        value={displayedText}
        suggestions={suggestions}
        disabled={disabled}
        placeholder={resolvedPlaceholder}
        dataAttribute={dataAttribute}
        onChange={handleInputChange}
      />
      {activeError && (
        <p
          id={hintId}
          className="studio-expr-hint is-error"
          role="status"
          data-template-error={mode === 'template' ? 'true' : undefined}
          data-expr-syntax-error={mode === 'expr' ? 'true' : undefined}
        >
          {activeError}
        </p>
      )}
    </div>
  );
}
