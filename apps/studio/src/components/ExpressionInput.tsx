'use client';

import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  applyExpressionSuggestion,
  filterExpressionSuggestions,
  findActiveExpressionToken,
  shouldAutoOpenExpressionToken,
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
  const [cursorPos, setCursorPos] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const clampedCursor = Math.max(0, Math.min(cursorPos, value.length));
  const activeToken = useMemo(
    () => findActiveExpressionToken(value, clampedCursor, mode),
    [value, clampedCursor, mode],
  );

  const filtered = useMemo(() => {
    if (!open || !activeToken) return [];
    return filterExpressionSuggestions(suggestions, activeToken.query).slice(0, MAX_VISIBLE_SUGGESTIONS);
  }, [open, activeToken, suggestions]);

  const isOpen = open && !disabled && activeToken !== null && filtered.length > 0;
  const boundedIndex = filtered.length > 0 ? Math.max(0, Math.min(activeIndex, filtered.length - 1)) : -1;
  const activeOptionId = isOpen && boundedIndex >= 0 ? `${listboxId}-opt-${boundedIndex}` : undefined;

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
    const token = findActiveExpressionToken(nextValue, nextCursor, mode);
    if (shouldAutoOpenExpressionToken(token, mode, suggestions)) {
      setOpen(true);
      setActiveIndex(0);
    } else if (!token) {
      setOpen(false);
    } else if (mode === 'expr' && !token.query) {
      setOpen(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (disabled) return;
    if (event.ctrlKey && !event.altKey && (event.code === 'Space' || event.key === ' ')) {
      event.preventDefault();
      const nextCursor = readCursor(event.currentTarget, value.length);
      setCursorPos(nextCursor);
      const token = findActiveExpressionToken(value, nextCursor, mode);
      if (token) {
        setOpen(true);
        setActiveIndex(0);
      } else if (mode === 'template') {
        const before = value.slice(0, nextCursor);
        const after = value.slice(nextCursor);
        const inserted = `${before}{{ ${after}`;
        const updatedCursor = nextCursor + 3;
        onChange(inserted);
        setCursorPos(updatedCursor);
        setOpen(true);
        setActiveIndex(0);
        window.requestAnimationFrame(() => {
          const el = currentField();
          if (!el) return;
          el.focus();
          try {
            el.setSelectionRange(updatedCursor, updatedCursor);
          } catch {
            return;
          }
        });
      }
      return;
    }

    if (!isOpen) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(index => (index + 1) % filtered.length);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(index => (index - 1 + filtered.length) % filtered.length);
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
      setActiveIndex(0);
    }
  };

  const syncCursor = (element: HTMLInputElement | HTMLTextAreaElement) => {
    const nextCursor = readCursor(element, value.length);
    setCursorPos(nextCursor);
    if (open) {
      const token = findActiveExpressionToken(value, nextCursor, mode);
      if (!token) setOpen(false);
    }
  };

  const commonProps = {
    id,
    role: 'combobox' as const,
    'aria-label': ariaLabel,
    'aria-expanded': isOpen,
    'aria-autocomplete': 'list' as const,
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
