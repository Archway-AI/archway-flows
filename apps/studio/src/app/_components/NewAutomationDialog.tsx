'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, SelectField } from '@archwayai/ui/ui';
import { FileUp, LayoutTemplate, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import { problemText, startsWhen } from '../../lib/automations';
import { commitImportedStudioFlow, MAX_IMPORT_FILE_BYTES } from '../../lib/import-flow';
import { blankAutomation, readImport, TOO_LARGE, type ImportPreview } from '../../lib/new-automation';
import { isSlugConflictError } from '../../lib/overview';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import type { StudioDataSource } from '../../lib/types';

export type NewStep = 'choose' | 'empty' | 'import';

const HEADINGS: Record<NewStep, readonly [title: string, line: string]> = {
  choose: ['New automation', 'Choose how to start.'],
  empty: ['Start empty', 'Give it a name and choose what starts it.'],
  import: ['Import from n8n or a file', 'Paste or upload an export from n8n or Shopify Flow, or an Archway file. Saved passwords are left out.'],
};

const TRIGGER_CHOICES = [
  { value: 'manual', label: startsWhen({ type: 'manual' }).words },
  { value: 'schedule', label: startsWhen({ type: 'schedule' }).words },
  { value: 'form', label: startsWhen({ type: 'form' }).words },
  { value: 'chat', label: startsWhen({ type: 'chat' }).words },
  { value: 'webhook', label: startsWhen({ type: 'webhook' }).words },
  ...WEBHOOK_PROVIDERS.filter(provider => provider.id !== 'archway' && provider.id !== 'standard_webhooks').map(provider => ({
    value: `webhook:${provider.id}`,
    label: startsWhen({ type: 'webhook', provider: provider.id }).words,
  })),
];

function ForDevelopers({ children }: { children: ReactNode }) {
  return (
    <details className="studio-auto-developers">
      <summary>For developers</summary>
      {children}
    </details>
  );
}

function AddressField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="studio-auto-field">
      <span>Address name (slug)</span>
      <Input className="mono" placeholder="Made from the name" value={value} onChange={event => onChange(event.target.value)} />
    </label>
  );
}

function StartEmpty({ dataSource, onBack }: { dataSource: StudioDataSource; onBack: () => void }) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [choice, setChoice] = useState('manual');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');

  async function create() {
    if (busy) return;
    const draft = blankAutomation(name, address, choice);
    setBusy(true);
    setProblem('');
    try {
      const saved = dataSource.createNewFlow ? await dataSource.createNewFlow(draft) : await dataSource.saveDraft(draft);
      router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
    } catch (reason) {
      setProblem(
        !isSlugConflictError(reason)
          ? problemText(reason, 'The automation could not be created.')
          : address.trim()
            ? `The address name "${draft.slug}" is already used.`
            : 'An automation with this name already exists. Choose another name.',
      );
      setBusy(false);
    }
  }

  return (
    <form
      className="studio-auto-form"
      onSubmit={event => {
        event.preventDefault();
        void create();
      }}
    >
      <label className="studio-auto-field">
        <span>Name</span>
        <Input autoFocus placeholder="Untitled automation" value={name} onChange={event => setName(event.target.value)} />
      </label>
      <div className="studio-auto-field">
        <span aria-hidden="true">Starts when</span>
        <SelectField aria-label="Starts when" options={TRIGGER_CHOICES} value={choice} onValueChange={setChoice} />
        {choice === 'schedule' && <small>Every day at 9:00 UTC to begin with. You can change it next.</small>}
      </div>
      <ForDevelopers>
        <AddressField value={address} onChange={setAddress} />
      </ForDevelopers>
      {problem && (
        <p className="studio-auto-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="studio-auto-form-actions">
        <Button onClick={onBack}>Back</Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Creating…' : 'Create and open'}
        </Button>
      </div>
    </form>
  );
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What the file holds, in words, with what a developer needs under one heading. */
export function ImportSummary({ preview, children }: { preview: ImportPreview | null; children?: ReactNode }) {
  const report = preview?.kind === 'flow' ? preview : null;
  const notes = report ? [...report.errors, ...report.warnings] : [];
  const detail = preview?.kind === 'error' ? preview.detail : undefined;
  return (
    <>
      {preview?.kind === 'error' && (
        <p className="studio-auto-problem" role="alert">
          {preview.message}
        </p>
      )}
      {preview?.kind === 'native' && (
        <p className="studio-auto-summary">
          <strong>{preview.definition.title}</strong>: {counted(preview.definition.nodes.length, 'step', 'steps')}.
        </p>
      )}
      {report && (
        <div className="studio-auto-summary">
          <p>
            <strong>{report.sourceName}</strong> from {report.source === 'n8n' ? 'n8n' : 'Shopify Flow'}
          </p>
          <ul>
            <li>{counted(report.mappedNodes, 'step', 'steps')} brought over</li>
            {report.fallbackNodes > 0 && <li>{counted(report.fallbackNodes, 'step needs', 'steps need')} setting up</li>}
            {report.translatedExpressions > 0 && <li>{counted(report.translatedExpressions, 'value', 'values')} translated</li>}
            {report.strippedCredentials > 0 && <li>{counted(report.strippedCredentials, 'saved password', 'saved passwords')} left out</li>}
            {report.warnings.length > 0 && <li>{counted(report.warnings.length, 'thing', 'things')} to check after import</li>}
          </ul>
          {!report.ok && (
            <p className="studio-auto-problem" role="alert">
              {counted(report.errors.length, 'problem stops', 'problems stop')} this from being saved.
            </p>
          )}
        </div>
      )}
      {(children || detail || notes.length > 0) && (
        <ForDevelopers>
          {detail && <p className="mono">{detail}</p>}
          {notes.length > 0 && (
            <ul>
              {notes.slice(0, 16).map((note, index) => (
                <li key={`${note.code}-${index}`}>
                  <code className="mono">{note.code}</code>: {note.message}
                </li>
              ))}
            </ul>
          )}
          {children}
        </ForDevelopers>
      )}
    </>
  );
}

function ImportFile({ dataSource, onBack, onOpenApi }: { dataSource: StudioDataSource; onBack: () => void; onOpenApi: () => void }) {
  const router = useRouter();
  const [text, setText] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const preview = useMemo(() => readImport(text, address), [text, address]);
  const definition = preview && preview.kind !== 'error' ? preview.definition : null;

  async function save() {
    if (busy || !definition) return;
    setBusy(true);
    setProblem('');
    try {
      const saved = await commitImportedStudioFlow(dataSource, definition, address);
      router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
    } catch (reason) {
      setProblem(
        isSlugConflictError(reason) && address.trim()
          ? `The address name "${address.trim()}" is already used.`
          : problemText(reason, 'The automation could not be imported.'),
      );
      setBusy(false);
    }
  }

  return (
    <div className="studio-auto-form">
      <label className="studio-auto-field">
        <span>Upload a file</span>
        <input
          autoFocus
          type="file"
          accept="application/json,.json"
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            setProblem(file.size > MAX_IMPORT_FILE_BYTES ? TOO_LARGE : '');
            if (file.size > MAX_IMPORT_FILE_BYTES) return;
            void file.text().then(setText, () => setProblem('The file could not be read.'));
          }}
        />
      </label>
      <label className="studio-auto-field">
        <span>Or paste its contents</span>
        <textarea className="studio-input mono" rows={6} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <ImportSummary preview={preview}>
        <AddressField value={address} onChange={setAddress} />
        <Button onClick={onOpenApi}>Make app steps from an OpenAPI file</Button>
      </ImportSummary>
      {problem && (
        <p className="studio-auto-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="studio-auto-form-actions">
        <Button onClick={onBack}>Back</Button>
        <Button variant="primary" disabled={busy || !definition} onClick={() => void save()}>
          {busy ? 'Importing…' : 'Import and open'}
        </Button>
      </div>
    </div>
  );
}

function Choice({ icon, title, line }: { icon: ReactNode; title: string; line: string }) {
  return (
    <>
      <span className="studio-auto-choice-icon" aria-hidden="true">
        {icon}
      </span>
      <span>
        <strong>{title}</strong>
        <small>{line}</small>
      </span>
    </>
  );
}

export function NewAutomationDialog({
  step,
  onStep,
  onOpenApi,
  dataSource,
}: {
  step: NewStep;
  onStep: (step: NewStep | null) => void;
  onOpenApi: () => void;
  dataSource: StudioDataSource;
}) {
  const [title, line] = HEADINGS[step];
  const openApiNext = useRef(false);
  // The dialog has no trigger of its own, so it remembers where focus was.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  // "Back" puts focus on the choice that was left.
  const [left, setLeft] = useState<NewStep>();
  const back = () => {
    setLeft(step);
    onStep('choose');
  };
  // The import window opens after this one has closed, so each puts focus back where it was.
  const toOpenApi = () => {
    openApiNext.current = true;
    onStep(null);
  };
  return (
    <Dialog open onOpenChange={open => !open && onStep(null)}>
      <DialogContent
        onCloseAutoFocus={event => {
          event.preventDefault();
          opener?.focus();
          if (openApiNext.current) onOpenApi();
        }}
        className="max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] overflow-y-auto max-sm:p-4 max-sm:[&>button]:top-2 max-sm:[&>button]:right-2 max-sm:[&>button]:flex max-sm:[&>button]:size-11 max-sm:[&>button]:items-center max-sm:[&>button]:justify-center">
        {/* The dialog renders outside the page, so it needs the page's style scope again. */}
        <div className="studio-frame-body">
          <div className="studio-auto-dialog">
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{line}</DialogDescription>
            </DialogHeader>
            {step === 'empty' && <StartEmpty dataSource={dataSource} onBack={back} />}
            {step === 'import' && <ImportFile dataSource={dataSource} onBack={back} onOpenApi={toOpenApi} />}
            {step === 'choose' && (
              <div className="studio-auto-choices">
                <button type="button" autoFocus={left === 'empty'} onClick={() => onStep('empty')}>
                  <Choice icon={<Plus size={16} />} title="Start empty" line="Open a blank automation and add your own steps." />
                </button>
                <Link href="/templates">
                  <Choice
                    icon={<LayoutTemplate size={16} />}
                    title="Start from a template"
                    line={`Copy one of ${listAllStudioTemplates().length} ready-made automations.`}
                  />
                </Link>
                <button type="button" autoFocus={left === 'import'} onClick={() => onStep('import')}>
                  <Choice icon={<FileUp size={16} />} title="Import from n8n or a file" line="Paste or upload an export from n8n or Shopify Flow, or an Archway file." />
                </button>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
