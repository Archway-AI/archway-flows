'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, RadioGroup, SelectField, SidePanel, Disclosure } from '@archwayai/ui/ui';
import { Upload, Copy, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import { problemText, startsWhen } from '../../lib/automations';
import { commitImportedStudioFlow, MAX_IMPORT_FILE_BYTES } from '../../lib/import-flow';
import { blankAutomation, readImport, NOT_AN_EXPORT, TOO_LARGE, type ImportPreview } from '../../lib/new-automation';
import { isSlugConflictError } from '../../lib/overview';
import type { StudioDataSource } from '../../lib/types';

export interface ImportSource {
  tab: 'n8n' | 'shopify' | 'openapi';
  fileName?: string;
  text: string;
  address: string;
}

import { listAllStudioTemplates } from '../../lib/standalone-catalog';

export type NewStep = 'choose' | 'empty' | 'import';

const HEADINGS: Record<NewStep, readonly [title: string, line: string]> = {
  choose: ['New automation', 'Choose how to start.'],
  empty: ['Start empty', 'Give it a name and choose what starts it.'],
  import: ['Import from n8n or a file', 'Paste or upload an n8n export or an Archway file. Saved passwords are left out. Files can be up to 1 MiB.'],
};

export const TRIGGER_CHOICES = [
  { value: 'manual', label: startsWhen({ type: 'manual' }).words },
  { value: 'schedule', label: startsWhen({ type: 'schedule' }).words },
  { value: 'form', label: startsWhen({ type: 'form' }).words },
  { value: 'chat', label: startsWhen({ type: 'chat' }).words },
  { value: 'email', label: startsWhen({ type: 'email' }).words },
  { value: 'webhook', label: startsWhen({ type: 'webhook' }).words },
  ...WEBHOOK_PROVIDERS.filter(provider => provider.id !== 'archway' && provider.id !== 'standard_webhooks').map(provider => ({
    value: `webhook:${provider.id}`,
    label: startsWhen({ type: 'webhook', provider: provider.id }).words,
  })),
];

function ForDevelopers({ children, open }: { children: ReactNode; open?: boolean }) {
  return (
    <Disclosure open={open || undefined} summary="For developers">{children}</Disclosure>
  );
}

function AddressField({ value, onChange, conflict }: { value: string; conflict?: string; onChange: (value: string) => void }) {
  return (
    <label className="studio-auto-field">
      <span>Address name</span>
      <Input aria-invalid={!!conflict} placeholder={conflict || 'Made from the name'} value={value} onChange={event => onChange(event.target.value)} />
    </label>
  );
}

export type BackgroundCreation = { pending: true } | { pending: false; message: string };
type CreationProps = { background?: BackgroundCreation; onBackground?: (state: BackgroundCreation) => void };

function StartEmpty({ dataSource, onBack, onBackground }: CreationProps & { dataSource: StudioDataSource; onBack: () => void }) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [conflict, setConflict] = useState('');
  const [choice, setChoice] = useState('manual');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');

  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => { left.current = true; };
  }, []);
  function back() {
    left.current = true;
    if (busy) onBackground?.({ pending: true });
    onBack();
  }

  async function create() {
    if (busy) return;
    const draft = blankAutomation(name, address, choice);
    setBusy(true);
    setProblem('');
    try {
      const saved = dataSource.createNewFlow ? await dataSource.createNewFlow(draft) : await dataSource.saveDraft(draft);
      if (left.current) {
        onBackground?.({ pending: false, message: `Created ${draft.title}.` });
        return;
      }
      router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
    } catch (reason) {
      if (left.current) {
        onBackground?.({ pending: false, message: isSlugConflictError(reason)
          ? 'This address is already in use.' : problemText(reason, 'The automation could not be created.') });
        return;
      }
      if (isSlugConflictError(reason)) {
        setConflict(draft.slug);
      }
      setProblem(
        !isSlugConflictError(reason)
          ? problemText(reason, 'The automation could not be created.')
          : 'This address is already in use.',
      );
      setBusy(false);
    }
  }

  return (
    <SidePanel title="Start empty" onClose={back} footer={
      <div className="flex w-full justify-between gap-2">
        <Button onClick={back}>Back</Button>
        <Button form="create-automation" type="submit" variant={busy ? "secondary" : "primary"} disabled={busy}>
          {busy ? 'Creating…' : 'Create and open'}
        </Button>
      </div>
    }>
    <div className="studio-frame-body">
      <form id="create-automation"
        className="studio-auto-form"
        onSubmit={event => {
          event.preventDefault();
          void create();
        }}
      >
        <p>Give it a name and choose what starts it.</p>
        <label className="studio-auto-field">
          <span>Name</span>
          <Input autoFocus placeholder="Untitled automation" value={name} onChange={event => setName(event.target.value)} />
        </label>
        <div className="studio-auto-field">
            <span aria-hidden="true">Starts when</span>
            <SelectField aria-label="Starts when" options={TRIGGER_CHOICES} value={choice} onValueChange={setChoice} />
          <small>You can also start by hand, on a schedule, from a chat or from another service.</small>
          {conflict && <>
            <RadioGroup name="start" legend={<span className="studio-sr-only">Starts when</span>} options={TRIGGER_CHOICES.filter(item => !item.value.includes(':') || item.value === 'webhook:shopify')}
              value={choice} onValueChange={setChoice} />
          </>}
          {choice === 'schedule' && <small>Every day at 9:00 UTC to begin with. You can change it next.</small>}
        </div>
        <Disclosure summary="For developers" openOnError>
          <AddressField value={address} conflict={conflict} onChange={value => { setAddress(value); setConflict(''); setProblem(''); }} />
        </Disclosure>
        {problem && (
          <p className="studio-auto-problem" role="alert">
            {problem}
          </p>
        )}
      </form>
    </div>
    </SidePanel>
  );
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What the file holds, in words, with what a developer needs under one heading. */
export function ImportSummary({ preview, children, fileError }: { fileError?: string; preview: ImportPreview | null; children?: ReactNode }) {
  const report = preview?.kind === 'flow' ? preview : null;
  const notes = report ? [...report.errors, ...report.warnings] : [];
  const detail = preview?.kind === 'error' ? preview.detail : undefined;
  const reviewOff = report?.turnedOffSteps.filter(step => step.reviewReason).length ?? 0;
  const quietOff = (report?.turnedOffSteps.length ?? 0) - reviewOff;
  return (
    <>
      {preview?.kind === 'error' && (
        <p className="studio-auto-problem" role="alert">
          {preview.message}
          {detail && <span className="block break-words">{detail}</span>}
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
          {report.ok ? (
          <ul>
            <li>{counted(report.mappedNodes, 'step', 'steps')} brought over</li>
            {report.placeholderWarnings.length > 0 ? (
              <li>
                {counted(report.placeholderWarnings.length, 'unresolved migration placeholder blocks', 'unresolved migration placeholders block')} publishing until replaced or removed
              </li>
            ) : report.fallbackNodes > report.turnedOffSteps.length ? (
              <li>{counted(report.fallbackNodes - report.turnedOffSteps.length, 'step needs', 'steps need')} setting up</li>
            ) : null}
            {reviewOff > 0 && (
              <li>{counted(reviewOff, 'turned-off step needs review and blocks publishing. Replace it or remove it before publishing.', 'turned-off steps need review and block publishing. Replace or remove them before publishing.')}</li>
            )}
            {quietOff > 0 && <li>{counted(quietOff, 'turned-off step stays as a placeholder', 'turned-off steps stay as placeholders')}</li>}
            {report.translatedExpressions > 0 && <li>{counted(report.translatedExpressions, 'value', 'values')} translated</li>}
            {report.strippedCredentials > 0 && <li>{counted(report.strippedCredentials, 'saved password', 'saved passwords')} left out</li>}
            {report.warnings.length > 0 && <li>{counted(report.warnings.length, 'thing', 'things')} to check after import</li>}
          </ul>
          ) : (
            <>
            {report.placeholderWarnings.length > 0 && <p className="studio-auto-problem" role="status">{counted(report.placeholderWarnings.length, 'unresolved migration placeholder blocks', 'unresolved migration placeholders block')} publishing until replaced or removed</p>}
            <p className="studio-auto-problem" role="alert">
              {counted(report.errors.length, 'problem stops', 'problems stop')} this from being saved.
            </p>
            </>
          )}
        </div>
      )}
      {notes.length > 0 && (
        <ul className="studio-auto-problem">
          {notes.map((note, index) => <li key={index}>{note.message}</li>)}
        </ul>
      )}
      {(children || notes.length > 0) && (
        <ForDevelopers open={Boolean(fileError) || preview?.kind === 'error'}>

          {notes.length > 0 && (
            <ul>
              {notes.slice(0, 16).map((note, index) => (
                <li key={`${note.code}-${index}`}>
                  <code className="mono">{note.code}</code>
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

const importExample = `{
  "name": "Restock ping",
  "nodes": [
    { "type": "n8n-nodes-base.shopifyTrigger", … },
    { "type": "n8n-nodes-base.slack", … }
  ]
}`;

function ImportFile({ dataSource, onBack, onReview }: { dataSource: StudioDataSource; onBack: () => void; onReview: (input: ImportSource) => void }) {
  const router = useRouter();
  const pasted = useRef('');
  const [text, setText] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [selectedFile, setSelectedFile] = useState('');
  const fileSeq = useRef(0);
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  const preview = useMemo(() => reading || fileError ? null : readImport(text, address), [text, address, reading, fileError]);
  const definition = preview && preview.kind !== 'error' ? preview.definition : null;

  async function save() {
    if (busy || !definition || reading || fileError) return;
    if (preview?.kind === 'flow') {
      if (preview.ok) onReview({ tab: preview.source, text, address, fileName: selectedFile });
      return;
    }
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
    <div className="studio-auto-form" data-import-error={!!fileError || preview?.kind === 'error'}>
      <label className="studio-auto-field">
        <span className="flex flex-wrap items-center gap-2">
          <span className="studio-button"><Upload size={15} aria-hidden />Choose file</span>
          {selectedFile ? <span className="break-all">{selectedFile}</span> :
            !fileError && preview?.kind !== 'error' && <span className="font-normal text-ds-dim">or paste its contents below</span>}
        </span>
        <input
          className="studio-sr-only"
          aria-label="Choose file"
          type="file"
          accept="application/json,.json"
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            setSelectedFile(file.name);
            setText(pasted.current);
            const seq = ++fileSeq.current;
            setProblem('');
            setFileError(file.size > MAX_IMPORT_FILE_BYTES ? TOO_LARGE : '');
            setReading(file.size <= MAX_IMPORT_FILE_BYTES);
            if (file.size > MAX_IMPORT_FILE_BYTES) return;
            void file.text().then(value => {
              if (seq !== fileSeq.current) return;
              const result = readImport(value, address);
              if (result?.kind === 'error' && result.message === NOT_AN_EXPORT) {
                setFileError([result.message, result.detail].filter(Boolean).join(' '));
              } else {
                setText(value);
              }
            }, () => {
              if (seq === fileSeq.current) setFileError('Choose a readable file no larger than 1 MiB.');
            }).finally(() => { if (seq === fileSeq.current) setReading(false); });
          }}
        />
      </label>
      <label className="studio-auto-field">
        <span className={fileError || preview?.kind === 'error' ? '' : 'studio-sr-only'}>Or paste its contents</span>
        <textarea aria-invalid={preview?.kind === 'error'} placeholder={fileError || preview?.kind === 'error' ? 'Paste JSON' : importExample} className="studio-input" rows={fileError || preview?.kind === 'error' ? 3 : 8} value={text} onChange={event => {
          fileSeq.current++;
          setReading(false);
          setFileError('');
          setProblem('');
          setSelectedFile('');
          pasted.current = event.target.value;
          setText(event.target.value);
        }} />
      </label>
      {fileError && <p role="alert" className="studio-auto-problem">{fileError}</p>}
      <ImportSummary key={fileError || preview?.kind} preview={preview} fileError={fileError}>
        <AddressField value={address} onChange={setAddress} />
        {!fileError && preview?.kind !== 'error' && <button type="button" className="studio-inline-link" onClick={() => onReview({ tab: 'openapi', text: '', address: '' })}>Make app steps from an OpenAPI file</button>}
      </ImportSummary>
      {!fileError && !preview && <p className="text-[0.8125rem] text-ds-dim">You can also use a Shopify Flow export or an API file.</p>}
      {problem && (
        <p className="studio-auto-problem" role="alert">
          {problem}
        </p>
      )}
      <DialogFooter>
        <Button className="mr-auto" disabled={busy} onClick={onBack}>Back</Button>
        <Button variant="primary" disabled={busy || reading || !!fileError || !definition || (preview?.kind === 'flow' && !preview.ok)} onClick={() => void save()}>
          {busy ? 'Importing…' : preview?.kind === 'native' || fileError || preview?.kind === 'error' ? 'Import and open' : 'Check the file'}
        </Button>
      </DialogFooter>
    </div>
  );
}

function Choice({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <>
      <span className="studio-auto-choice-icon" aria-hidden="true">
        {icon}
      </span>
      <span>
        <strong>{title}</strong>
        <span className="text-ds-muted text-[13px] leading-[18px]">{detail}</span>
      </span>
    </>
  );
}

export function NewAutomationDialog({
  step,
  onStep,
  onReview,
  dataSource, background, onBackground,
}: CreationProps & {
  step: NewStep;
  onStep: (step: NewStep | null) => void;
  onReview: (input: ImportSource) => void;
  dataSource: StudioDataSource;
}) {
  const [title, line] = HEADINGS[step];
  const openingPanel = useRef(false);
  const review = useRef<ImportSource | null>(null);
  // The dialog has no trigger of its own, so it remembers where focus was.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  // "Back" puts focus on the choice that was left.
  const [left, setLeft] = useState<NewStep>();
  const back = () => {
    setLeft(step);
    onStep('choose');
  };
  // The import window opens after this one has closed, so each puts focus back where it was.
  const toReview = (input: ImportSource) => {
    review.current = input;
    onStep(null);
  };
  if (step === 'empty') return <StartEmpty onBackground={onBackground} dataSource={dataSource} onBack={back} />;
  return (
    <Dialog open onOpenChange={open => !open && onStep(null)}>
      <DialogContent
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (openingPanel.current) {
            openingPanel.current = false;
            document.querySelector<HTMLInputElement>('#create-automation input')?.focus();
          } else opener?.focus();
          if (review.current) onReview(review.current);
        }}
        className={`${step === 'import' ? 'max-w-[35rem]' : ''} max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] overflow-y-auto max-sm:[--aui-dialog-pad:1rem] max-sm:[&>button]:top-2 max-sm:[&>button]:right-2 max-sm:[&>button]:flex max-sm:[&>button]:size-11 max-sm:[&>button]:items-center max-sm:[&>button]:justify-center`}>
        {/* The dialog renders outside the page, so it needs the page's style scope again. */}
        <div className="studio-frame-body">
          <div className="studio-auto-dialog">
            <DialogHeader className={step === 'import' ? 'gap-2 pb-0' : 'pb-0'}>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{line}</DialogDescription>
            </DialogHeader>
            {step === 'import' && <ImportFile dataSource={dataSource} onBack={back} onReview={toReview} />}
            {step === 'choose' && (
              <div className="studio-auto-choices">
                {background && <p role="status">{background.pending ? 'Creating…' : background.message}</p>}
                <button type="button" disabled={background?.pending} autoFocus={left === 'empty'} onClick={() => { openingPanel.current = true; onStep('empty'); }}>
                  <Choice icon={<Plus size={16} />} title="Start empty" detail="Open a blank automation and add your own steps." />
                </button>
                <Link href="/templates">
                  <Choice
                    icon={<Copy size={16} />}
                    title="Start from a template"
                    detail={`Copy one of ${listAllStudioTemplates().length} ready-made automations.`}
                  />
                </Link>
                {background && <p role="status">{background.pending ? 'Creating…' : background.message}</p>}
                <button type="button" disabled={background?.pending} autoFocus={left === 'import'} onClick={() => onStep('import')}>
                  <Choice icon={<Upload size={16} />} title="Import from n8n or a file" detail="Paste or upload n8n, Shopify Flow or Archway JSON." />
                </button>
                <DialogFooter><Button onClick={() => onStep(null)}>Cancel</Button></DialogFooter>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
