'use client';

import { SelectField, type SelectFieldProps } from '@archwayai/ui/ui';

// An empty string is a real choice in flow definitions. The shared select
// reserves it for clearing, so encode every value, including user-defined ones.
export function EditorSelect({ options, value, onValueChange, ...props }: SelectFieldProps) {
  const emptyChoice = value === '' && !options.some(option => option.value === '');
  return (
    <SelectField
      {...props}
      options={options.map(option => ({ ...option, value: '=' + option.value }))}
      value={value === undefined ? undefined : emptyChoice ? '' : '=' + value}
      onValueChange={encoded => onValueChange?.(encoded.slice(1))}
    />
  );
}
