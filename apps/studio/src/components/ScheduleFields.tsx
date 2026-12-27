import { useEffect, useState } from 'react';
import { EditorSelect } from './EditorSelect';

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function ScheduleFields({ cron, invalid, disabled, onChange }: {
  cron: string;
  invalid?: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [lastValid, setLastValid] = useState('');
  useEffect(() => {
    if (!invalid) setLastValid(cron);
  }, [cron, invalid]);
  const displayed = invalid ? lastValid : cron;
  const simple = /^(\d{1,2}) (\d{1,2}) \* \* ([0-6*])$/.exec(displayed);
  if (invalid && !simple) return <>{['Day', 'Time'].map(label => (
    <label className="studio-field" key={label}>
      <span className="studio-field-label">{label}</span>
      <input className="studio-input" disabled value="—" />
    </label>
  ))}</>;
  if (!simple || Number(simple[1]) > 59 || Number(simple[2]) > 23) {
    return <p className="studio-help">Edit the schedule code under For developers. <code>{cron}</code></p>;
  }
  const [, minute, hour, day] = simple;
  return <>
    <label className="studio-field">
      <span className="studio-field-label">Day</span>
      <EditorSelect disabled={disabled || invalid} value={day!}
        options={[{ label: 'Every day', value: '*' }, ...days.map((label, i) => ({ label, value: String(i) }))]}
        onValueChange={next => onChange(`${minute} ${hour} * * ${next}`)} />
    </label>
    <label className="studio-field">
      <span className="studio-field-label">Time</span>
      <input className="studio-input" type="time" disabled={disabled || invalid}
        value={`${hour!.padStart(2, '0')}:${minute!.padStart(2, '0')}`}
        onChange={event => {
          if (!event.target.value) return;
          const [h, m] = event.target.value.split(':').map(Number);
          onChange(`${m} ${h} * * ${day}`);
        }} />
    </label>
  </>;
}
