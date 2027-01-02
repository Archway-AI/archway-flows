'use client';

import { Disclosure } from '@archwayai/ui/ui';
import { Play } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import {
  buildInputSuggestions,
  filterInputSuggestions,
  formatReturnJson,
  HIGHLIGHT_MAX_CHARS,
  insertAtSelection,
  runCodePreviewGuarded,
  tokenizeCode,
  type CodeLanguage,
  type CodePreviewResult,
  type CodePreviewRunner,
  type InputSuggestion,
} from '../lib/code-editor-utils';
import {
  buildCodeContextChips,
  collectBindableCodeInputSources,
  type ExpressionSuggestion,
} from '../lib/expression-autocomplete';
import '../wave5c.css';

export type CodeInputBindingState = 'omitted' | 'literal' | 'bound_pinned' | 'bound_unpinned';

export interface CodeNodeEditorProps {
  value: string;
  language: CodeLanguage;
  onChange: (value: string) => void;
  onLanguageChange: (language: CodeLanguage) => void;
  previewInput?: unknown;
  contextSuggestions?: readonly ExpressionSuggestion[];
  inputExpr?: string;
  inputBindingState?: CodeInputBindingState;
  unpinnedSourceLabel?: string;
  onBindInputExpr?: (expr: string) => void;
  runner?: CodePreviewRunner | null;
  label?: string;
  disabled?: boolean;
}

const PREVIEW_LOG_LABEL = 'Preview log (not available in production runner)';

const LANGUAGES: ReadonlyArray<{ id: CodeLanguage; label: string }> = [
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
];

export function HighlightedCode({ source }: { source: string }) {
  const tokens = useMemo(() => tokenizeCode(source), [source]);
  return (
    <>
      {tokens.map(token =>
        token.kind === 'whitespace' ? (
          token.text
        ) : (
          <span key={token.start} className={`w5c-tok w5c-tok-${token.kind}`}>
            {token.text}
          </span>
        ),
      )}
      {'\n'}
    </>
  );
}

export function CodePreviewOutput({ result }: { result: CodePreviewResult }) {
  if (result.stage === 'compile') {
    return (
      <p className="w5c-code-error" role="alert">
        Code could not be compiled at line {result.line}, column {result.column}: {result.error}
      </p>
    );
  }
  if (result.stage === 'unavailable') {
    return (
      <p className="w5c-code-error" role="alert">
        {result.error}
      </p>
    );
  }
  return (
    <div className="w5c-code-output">
      <p className="w5c-code-meta" role="status">
        <span className={result.ok ? 'is-ok' : 'is-failed'}>{result.ok ? 'Finished' : 'Failed'}</span>
        <span>{result.durationMs} ms</span>
        {result.truncated && <span>Output truncated</span>}
      </p>
      {result.error && (
        <p className="w5c-code-error" role="alert">
          {result.error}
        </p>
      )}
      {result.warnings.map(warning => (
        <p key={warning} className="w5c-code-warning" role="status">
          {warning}
        </p>
      ))}
      {result.logs.length > 0 && (
        <ul className="w5c-code-logs" aria-label={PREVIEW_LOG_LABEL}>
          <li className="w5c-code-log-heading">{PREVIEW_LOG_LABEL}</li>
          {result.logs.map((entry, index) => (
            <li key={index} className={`is-${entry.level}`}>
              <span className="w5c-code-log-level">{entry.level}</span>
              <code className="mono">{entry.text}</code>
            </li>
          ))}
        </ul>
      )}
      {result.ok && (
        <div>
          <span className="studio-field-label">Return value</span>
          <pre className="w5c-code-return mono">{result.returned && result.returnJson ? formatReturnJson(result.returnJson) : 'No value returned'}</pre>
        </div>
      )}
    </div>
  );
}

export function CodeNodeEditor({
  value,
  language,
  onChange,
  onLanguageChange,
  previewInput,
  contextSuggestions,
  inputExpr,
  inputBindingState,
  unpinnedSourceLabel,
  onBindInputExpr,
  runner,
  label = 'Code',
  disabled = false,
}: CodeNodeEditorProps) {
  const baseId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightRef = useRef<HTMLPreElement | null>(null);
  const [query, setQuery] = useState('');
  const [showAllChips, setShowAllChips] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CodePreviewResult | null>(null);
  const effectivePreviewInput = previewInput === undefined ? null : previewInput;
  const normalizedInputExpr = typeof inputExpr === 'string' ? inputExpr.trim() : '';
  const effectiveBindingState: CodeInputBindingState =
    inputBindingState ??
    (normalizedInputExpr
      ? effectivePreviewInput === null
        ? 'bound_unpinned'
        : 'bound_pinned'
      : previewInput === undefined
        ? 'omitted'
        : 'literal');
  const suggestions = useMemo(() => buildInputSuggestions(effectivePreviewInput), [effectivePreviewInput]);
  const bindableSources = useMemo(
    () => collectBindableCodeInputSources(contextSuggestions ?? []),
    [contextSuggestions],
  );
  const contextChips = useMemo(
    () => buildCodeContextChips(contextSuggestions ?? [], effectivePreviewInput, normalizedInputExpr),
    [contextSuggestions, effectivePreviewInput, normalizedInputExpr],
  );
  const visibleChips = showAllChips ? contextChips : contextChips.slice(0, 8);
  const hasMatchingBindOption = bindableSources.some(src => src.expr === normalizedInputExpr);
  const showBindSelect = Boolean(onBindInputExpr && bindableSources.length > 0 && !disabled);
  const showChipsBar =
    contextChips.length > 0 ||
    showBindSelect ||
    effectiveBindingState === 'omitted' ||
    effectiveBindingState === 'bound_unpinned';
  const highlighted = value.length <= HIGHLIGHT_MAX_CHARS;
  const visible = useMemo<InputSuggestion[]>(() => filterInputSuggestions(suggestions, query).slice(0, 60), [suggestions, query]);

  const insertTextAtCursor = (insertText: string) => {
    if (disabled) return;
    const area = textareaRef.current;
    const start = area ? area.selectionStart : value.length;
    const end = area ? area.selectionEnd : value.length;
    const next = insertAtSelection(value, start, end, insertText);
    onChange(next.value);
    requestAnimationFrame(() => {
      if (!area) return;
      area.focus();
      area.setSelectionRange(next.cursor, next.cursor);
    });
  };

  const insertSuggestion = (suggestion: InputSuggestion) => {
    insertTextAtCursor(suggestion.insertText);
  };

  const run = async () => {
    setRunning(true);
    try {
      setResult(await runCodePreviewGuarded(value, language, effectivePreviewInput, { flush: onChange, ...(runner === undefined ? {} : { runner }) }));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="w5c-code">
      <div className="w5c-code-toolbar">
        <span className="studio-field-label" id={`${baseId}-label`}>
          {label}
        </span>
        <div role="radiogroup" aria-labelledby={`${baseId}-label`} className="w5c-code-language">
          {LANGUAGES.map(option => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={language === option.id}
              disabled={disabled}
              className={`studio-button${language === option.id ? ' is-active' : ''}`}
              onClick={() => onLanguageChange(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <button type="button" className="studio-button" onClick={run} disabled={running}>
          <Play size={13} aria-hidden="true" />
          <span>{running ? 'Running…' : 'Run preview'}</span>
        </button>
      </div>
      {showChipsBar && (
        <div className="studio-code-chips" role="group" aria-label="Insert context fields">
          <div className="studio-code-chips-head">
            <span className="studio-code-chips-label">
              {effectiveBindingState === 'omitted'
                ? 'Quick insert (unbound · input is null)'
                : normalizedInputExpr
                  ? `Quick insert (input ← ${normalizedInputExpr})`
                  : 'Quick insert (input)'}
            </span>
            {showBindSelect && (
              <select
                aria-label="Bind code input"
                className="studio-code-bind-select mono"
                value={hasMatchingBindOption ? normalizedInputExpr : ''}
                onChange={event => {
                  const next = event.target.value;
                  if (next && onBindInputExpr) onBindInputExpr(next);
                }}
              >
                {!hasMatchingBindOption && (
                  <option value="">
                    {normalizedInputExpr ? `Custom: ${normalizedInputExpr}` : 'Bind input to…'}
                  </option>
                )}
                {bindableSources.map(src => (
                  <option key={src.expr} value={src.expr}>
                    Bind input: {src.label}
                  </option>
                ))}
              </select>
            )}
          </div>
          {effectiveBindingState === 'omitted' && (
            <p className="w5c-code-warning" role="status" data-code-input-banner="omitted">
              No input binding set — runtime input is null. Bind to Trigger or an upstream step to pass data.
            </p>
          )}
          {effectiveBindingState === 'bound_unpinned' && (
            <p className="w5c-code-warning" role="status" data-code-input-banner="unpinned">
              Pin a sample on &ldquo;{unpinnedSourceLabel || normalizedInputExpr || 'upstream step'}&rdquo; to preview real data (current preview input is null).
            </p>
          )}
          {contextChips.length > 0 && (
            <div className="studio-code-chips-list">
              {visibleChips.map(chip => (
                <button
                  key={chip.id}
                  type="button"
                  className="studio-code-chip mono"
                  disabled={disabled}
                  title={chip.preview ? `${chip.detail ?? chip.label} · ${chip.preview}` : chip.detail ?? chip.label}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => insertTextAtCursor(chip.insertText)}
                >
                  <span>{chip.label}</span>
                  {chip.preview !== undefined && <span className="studio-code-chip-preview">{chip.preview}</span>}
                </button>
              ))}
              {contextChips.length > 8 && (
                <button
                  type="button"
                  className="studio-code-chip-more"
                  onClick={() => setShowAllChips(current => !current)}
                >
                  {showAllChips ? 'Show fewer' : `+${contextChips.length - 8} more`}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="w5c-code-surface">
        {highlighted && (
          <pre ref={highlightRef} className="w5c-code-highlight mono" aria-hidden="true">
            <HighlightedCode source={value} />
          </pre>
        )}
        <textarea
          ref={textareaRef}
          className={`w5c-code-input mono${highlighted ? '' : ' is-plain'}`}
          aria-labelledby={`${baseId}-label`}
          disabled={disabled}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={value}
          onChange={event => onChange(event.target.value)}
          onScroll={event => {
            if (!highlightRef.current) return;
            highlightRef.current.scrollTop = event.currentTarget.scrollTop;
            highlightRef.current.scrollLeft = event.currentTarget.scrollLeft;
          }}
        />
      </div>
      <Disclosure className="w5c-code-picker" summary={<>Input fields ({suggestions.length})</>}>
        {suggestions.length === 0 ? (
          <p className="studio-muted">Pin sample data upstream so this node's input has fields you can insert.</p>
        ) : (
          <>
            <input
              type="search"
              className="studio-input"
              aria-label="Filter input fields"
              placeholder="Filter fields"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            <ul className="w5c-code-suggestions">
              {visible.map(item => (
                <li key={item.insertText}>
                  <button type="button" className="w5c-code-suggestion" disabled={disabled} onClick={() => insertSuggestion(item)}>
                    <code className="mono">{item.insertText}</code>
                    <span className="studio-muted">
                      {item.type ?? item.source}
                      {item.sample ? ` · ${item.sample}` : ''}
                    </span>
                  </button>
                </li>
              ))}
              {visible.length === 0 && <li className="studio-muted">No matching fields</li>}
            </ul>
          </>
        )}
      </Disclosure>
      {result && <CodePreviewOutput result={result} />}
    </div>
  );
}
