import { amountRange, currencyPlaces, decimalAmount, minorUnits } from '../lib/money';
import { controlIssues, pathsBlockedBySkip, MAX_EXPIRY } from '../lib/control-issues';
import { createPortal } from 'react-dom';
import { useState } from 'react';
import { displayField } from '../lib/display-values';
import type { ExtensionManifest, StudioDataSource, StudioFlow, StudioNode } from '../lib/types';
import type { UpstreamPath } from '../lib/upstream-schema';
import { SubflowFields } from './SubflowFields';
import { EditorSelect } from './EditorSelect';

interface Props {
  node: StudioNode;
  flow: StudioFlow;
  disabled: boolean;
  parallelJoin: boolean;
  detailsTarget?: HTMLDivElement | null;
  paths: readonly UpstreamPath[];
  manifests: readonly ExtensionManifest[];
  dataSource: StudioDataSource;
  update: (key: string, value: unknown) => void;
  onChange: (next: StudioNode) => void;
}

function Custom({ label }: { label: string }) {
  return <p>{label} uses a custom value. See For developers.</p>;
}

const units = [
  { seconds: 86400, name: 'day' }, { seconds: 3600, name: 'hour' },
  { seconds: 60, name: 'minute' }, { seconds: 1, name: 'second' },
];

function Duration({ label, value, disabled, change, expiry = false }: {
  label: string; value: unknown; disabled: boolean; change: (seconds: number) => void; expiry?: boolean;
}) {
  const [invalid, setInvalid] = useState(false);
  const [chosen, setChosen] = useState<number>();
  // Temporal stores timer intervals in signed nanoseconds. Event and approval deadlines cap at a week.
  const max = expiry ? MAX_EXPIRY : 9223372036;
  const min = expiry ? 1 : 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    if (expiry) return <p>{label} · Correct the deadline under For developers.</p>;
    return <p role="alert">{label} uses a custom value{typeof value === 'number' && ` (${value} seconds)`}. See For developers.</p>;
  }
  const unit = chosen && value % chosen === 0 ? chosen :
    (value && units.find(item => value % item.seconds === 0)?.seconds) || 1;
  const count = value / unit;
  return <div className="studio-field">
    <span className="studio-field-label">{label}</span>
    <div className="studio-duration">
      <input aria-label={label} className="studio-input" type="number" min={min} max={Math.floor(max / unit)}
        value={count} disabled={disabled} onChange={event => {
          const amount = event.target.valueAsNumber;
          const valid = Number.isInteger(amount) && amount >= min && amount * unit <= max;
          setInvalid(!valid);
          if (valid) {
            setChosen(unit);
            change(amount * unit);
          }
        }} />
      <EditorSelect aria-label={label + ' unit'} value={String(unit)} disabled={disabled}
        options={units.map(({ name, seconds }) => ({ value: String(seconds),
          label: count === 1 ? name : name + 's', disabled: count * seconds > max }))}
        onValueChange={next => { setInvalid(false); setChosen(Number(next)); change(count * Number(next)); }} />
    </div>
    {invalid && <p role="alert">{expiry ? 'Enter whole units, at least 1 second and at most 7 days.' :
      'Enter whole units from 0 to ' + Math.floor(max / unit) + '.'} The previous value was kept.</p>}
  </div>;
}

function ApprovalAmount({ amount, currency, disabled, change }: {
  amount: unknown; currency: unknown; disabled: boolean; change: (amount: number) => void;
}) {
  const [editing, setEditing] = useState<string>();
  const places = currencyPlaces(currency);
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
    return <p>Amount · {typeof amount === 'number' ? amount + ' minor units' : 'Custom value'} under For developers {typeof currency === 'string' && currency}</p>;
  }
  if (places === undefined) return <p>Amount · {amount} minor units · Check currency under For developers</p>;
  const formatted = decimalAmount(amount, places);
  return <label className="studio-field">
    <span className="studio-field-label">Amount · {formatted} {String(currency)}</span>
    <input className="studio-input" aria-label="Amount" inputMode="decimal" disabled={disabled}
      value={editing ?? formatted} onBlur={() => setEditing(undefined)}
      onChange={event => {
        const next = event.target.value;
        setEditing(next);
        const units = minorUnits(next, places);
        if (units !== undefined) change(units);
      }} />
    {editing !== undefined && minorUnits(editing, places) === undefined &&
      <span role="alert">{amountRange(currency)} {places === 0 ? 'Use a whole number.' : `Use at most ${places} decimal places.`} The last valid amount is kept.</span>}
  </label>;
}

function actionName(value: string) {
  switch (value) {
    case 'commerce.hold.fulfillment':
    case 'commerce.order.hold_fulfillment': return 'Hold the shipment';
    case 'org.action.review': return 'Review an action';
    default: return displayField(value);
  }
}

function expression(value: unknown) {
  return value && typeof value === 'object' && '$expr' in value && typeof value.$expr === 'string'
    && Object.keys(value).length === 1 ? value.$expr : undefined;
}

function SourceField({ label, value, paths, disabled, change, optional = false }: {
  label: string; value: unknown; paths: readonly UpstreamPath[]; disabled: boolean;
  change: (value: unknown) => void; optional?: boolean;
}) {
  const current = expression(value);
  const options = new Map<string, string>();
  if (optional) options.set('', 'Any matching event');
  for (const item of paths) {
    if (item.group === 'functions' || !item.fieldLabel) continue;
    const source = item.path.startsWith('trigger.') ? 'the start' : item.sourceLabel;
    options.set(item.path, displayField(item.fieldLabel) + (source ? ' from ' + source : ''));
  }
  if (current && /^trigger\.(properties\.)?[A-Za-z_]\w*$/.test(current)) {
    const field = current.split('.').at(-1)!;
    options.set(current, optional && field === 'order_id' ? 'Order number' : displayField(field) + ' from the start');
  }
  if (value !== undefined && (!current || !options.has(current))) return <Custom label={label} />;
  return <div className="studio-field">
    <span className="studio-field-label">{label}</span>
    <EditorSelect aria-label={label} disabled={disabled || !options.size} value={current ?? ''}
      placeholder="Choose a field" options={Array.from(options, ([value, label]) => ({ value, label }))}
      onValueChange={path => change(path ? { $expr: path } : undefined)} />
    {!options.size && <p>No fields are available yet. See For developers.</p>}
  </div>;
}

export function ControlStepFields(props: Props) {
  const { node, disabled, update, paths, manifests } = props;
  const [customEvent, setCustomEvent] = useState(false);
  const problems = controlIssues(node, pathsBlockedBySkip(props.flow).has(node.id));
  const issues = problems.filter(issue => issue.code !== 'INVALID_AMOUNT')
    .map(issue => <p key={issue.code} role="alert">{issue.message}</p>);
  const amountIssue = problems.find(issue => issue.code === 'INVALID_AMOUNT');
  const [targetMode, setTargetMode] = useState<'field' | 'text'>();
  const duration = (label: string, key: string, expiry = true) =>
    <Duration label={label} disabled={disabled} expiry={expiry} change={value => update(key, value)}
      value={expiry && node[key] === undefined ? 86400 : node[key]} />;
  const text = (label: string, key: string) => {
    const value = node[key];
    if (value !== undefined && (typeof value !== 'string' || /[\r\n]/.test(value))) return <Custom label={label} />;
    return <label className="studio-field"><span className="studio-field-label">{label}</span>
      <input className="studio-input" aria-label={label} value={value ?? ''} disabled={disabled}
        onChange={event => update(key, event.target.value)} />
    </label>;
  };
  const source = (label: string, key: string, optional = false) =>
    <SourceField label={label} value={node[key]} disabled={disabled} optional={optional}
      paths={paths.filter(path => optional ? path.type === 'string' : path.type === 'array' || Array.isArray(path.sampleValue))}
      change={value => update(key, value)} />;
  switch (node.type) {
    case 'wait':
      return <section className="studio-inspector-section">
        {node.waitUntil === undefined ? duration('Wait for', 'durationSec', false) :
          <><Custom label="Wait until" />{typeof node.waitUntil === 'string' && <p>{node.waitUntil}</p>}</>}
      </section>;
    case 'hold_until': {
      const events = new Set(manifests.flatMap(manifest => manifest.triggers?.map(trigger => trigger.eventName) ?? []));
      if (typeof node.eventName === 'string') events.add(node.eventName);
      return <section className="studio-inspector-section">
        {!customEvent && typeof node.eventName === 'string' && node.eventName.trim() ? <div className="studio-field">
          <span className="studio-field-label">Continue when</span>
          <EditorSelect aria-label="Continue when" disabled={disabled} value={node.eventName}
            options={[...Array.from(events, value => ({ value, label: displayField(value) })),
              { value: '', label: 'Enter an event name' }]}
            onValueChange={value => value ? update('eventName', value) : setCustomEvent(true)} />
        </div> : text('Continue when', 'eventName')}
        {issues}
        {duration('Wait up to', 'timeoutSec')}
        {typeof node.correlationKey === 'string' ? text('Match by', 'correlationKey') : source('Match by', 'correlationKey', true)}
        {node.condition !== undefined && <p>The older condition is preserved under For developers. Only the event filter applies.</p>}
      </section>;
    }
    case 'subflow':
      return <section className="studio-inspector-section">
        <SubflowFields detailsTarget={props.detailsTarget} node={node} parent={props.flow.slug} disabled={disabled}
          dataSource={props.dataSource} onChange={props.onChange} />
      </section>;
    case 'for_each':
      return <section className="studio-inspector-section">
        {props.detailsTarget && expression(node.items) === 'trigger.properties.items'
          ? <><p className="flex justify-between"><span className="studio-muted">Items</span>Items from the start</p>
            {createPortal(source('Items', 'items'), props.detailsTarget)}</>
          : source('Items', 'items')}
      </section>;
    case 'approval': {
      const amount = node.amountCents;
      const currency = node.currency;
      return <section className="studio-inspector-section">
        <div className="studio-field"><span className="studio-field-label">Account</span>
          <EditorSelect aria-label="Account" value="ledger" disabled options={[{ value: 'ledger', label: 'Action Ledger' }]} /></div>
        {issues}
        {typeof node.ledgerAction === 'string' && node.ledgerAction.trim()
          ? <div className="flex justify-between text-[13px]"><span className="studio-muted">Ask about</span>
              {actionName(node.ledgerAction)}
            </div> : null}
        {node.target != null && typeof node.target !== 'string' && !expression(node.target)
          ? <Custom label="Target" />
          : (targetMode ?? (typeof node.target === 'string' ? 'text' : 'field')) === 'text'
            ? <>
                <div className="studio-target-choice">
                  {text('Target', 'target')}
                  <button type="button" className="studio-inline-link" disabled={disabled}
                    onClick={() => setTargetMode('field')}>Choose a field</button>
                </div>
                {typeof node.target === 'string' && /^\s*(trigger|steps|vars|loop)\./.test(node.target) &&
                  <p>This is sent as fixed text. Choose a field to use the order's value.</p>}
              </>
            : <>
                <div className="studio-target-choice">
                  <SourceField label="Target" value={expression(node.target) ? node.target : undefined}
                    paths={paths} disabled={disabled} change={value => { setTargetMode(undefined); update('target', value); }} />
                  {!expression(node.target) && <button type="button" className="studio-inline-link" disabled={disabled}
                    onClick={() => setTargetMode('text')}>Fixed text</button>}
                </div>
                {typeof node.target === 'string' && <p>Fixed text stays until you select a field.</p>}
              </>}
        <p>Risk · {typeof node.risk === 'string' ? displayField(node.risk) : node.risk === undefined ? 'Standard' : 'Custom value under For developers'}</p>
        {amount !== undefined && <ApprovalAmount amount={amount} currency={currency} disabled={disabled}
          change={value => update('amountCents', value)} />}
        {amountIssue && <p role="alert">{amountIssue.message}</p>}
        {duration('Expires after', 'expiresInSec')}
      </section>;
    }
    case 'merge': {
      const modes = [
        { value: 'wait_all_reachable', label: 'All reachable paths' },
        { value: 'first_completed', label: 'First completed path' },
        { value: 'n_of', label: 'A number of paths' },
        { value: 'join_by_key', label: 'Match by field' },
      ];
      const modeSelector = typeof node.mode === 'string' && modes.some(mode => mode.value === node.mode)
          ? <div className="studio-field">
              <span className="studio-field-label">Join paths</span>
              <EditorSelect aria-label="Join paths" value={node.mode} options={modes} disabled={disabled}
                onValueChange={value => update('mode', value)} />
            </div> : <Custom label="Join paths" />;
      const count = props.flow.edges.filter(edge => edge.to === node.id).length;
      return <section className="studio-inspector-section">
        {props.parallelJoin && <p className="studio-help">When joining parallel paths, this step runs even in draft and does not ask first.</p>}
        {props.detailsTarget && node.mode === 'wait_all_reachable'
          ? createPortal(modeSelector, props.detailsTarget) : modeSelector}
        {node.mode === 'n_of' && (node.n === undefined || typeof node.n === 'number'
          ? <label className="studio-field">Paths required
              <input type="number" className="studio-input" aria-label="Paths required" disabled={disabled}
                min={1} max={count} value={node.n ?? ''} onChange={event => {
                  const n = event.target.valueAsNumber;
                  if (Number.isInteger(n) && n > 0 && n <= count) update('n', n);
                }} />
            </label> : <Custom label="Paths required" />)}
        {node.mode === 'join_by_key' && text('Match by', 'joinKey')}
      </section>;
    }
    default: return null;
  }
}
