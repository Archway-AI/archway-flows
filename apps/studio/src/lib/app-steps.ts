import { ExtensionRegistry, type ConnectToolDescriptor, type ExtensionManifest } from '@archwayai/flows-extensions';
import type { FrameConsole } from '@archwayai/ui/frame';
import { appName } from './app-names';
import { DEFAULT_STUDIO_MANIFESTS, listUnavailableOptionalStepsForManifest } from './capabilities';
import { PLAIN_STEPS } from './plain-steps';

/** Pickers are left out on purpose: they only fill a choice in a form. */
export const STEP_KINDS = [
  { kind: 'event', label: 'Events', heading: 'Can start an automation' },
  { kind: 'lookup', label: 'Lookups', heading: 'Can look something up' },
  { kind: 'action', label: 'Actions', heading: 'Can do something' },
] as const;

export type StepKind = (typeof STEP_KINDS)[number]['kind'];

export interface AppStep {
  readonly id: string;
  readonly kind: StepKind;
  readonly name: string;
  readonly text: string;
  /** The event name or the operation, as a flow definition writes it. */
  readonly operation: string;
  /** Lookups and actions are pinned by hash. Events are not. */
  readonly tool?: ConnectToolDescriptor | undefined;
  readonly schemaHash?: string;
  readonly searchable: string;
}

export interface AppSteps {
  readonly slug: string;
  readonly name: string;
  readonly steps: readonly AppStep[];
  readonly unavailableOptionalSteps: readonly AppStep[];
}

export function listAppSteps(manifests: readonly ExtensionManifest[]): AppSteps[] {
  const registry = new ExtensionRegistry();
  manifests.forEach(manifest => registry.register(manifest));
  const tools = registry.exportConnectToolDescriptors();

  return manifests.map(manifest => {
    const step = (
      kind: StepKind,
      item: { id: string; title: string; description?: string },
      operation: string,
    ): AppStep => {
      const plain = Object.hasOwn(PLAIN_STEPS, item.id) ? PLAIN_STEPS[item.id] : undefined;
      const name = plain?.name ?? item.title;
      const text = plain?.text ?? item.description ?? '';
      return {
        id: item.id,
        kind,
        name,
        text,
        operation,
        tool: kind === 'event' ? undefined : tools[operation],
        schemaHash: kind === 'event' ? undefined : tools[operation]?.schemaHash,
        searchable: [name, text, item.title, item.id, operation].join('\n').toLowerCase(),
      };
    };
    const unavailableOptionalSteps: AppStep[] = listUnavailableOptionalStepsForManifest(manifest).map(entry => ({
      id: entry.id,
      kind: entry.kind,
      name: entry.name,
      text: entry.text,
      operation: entry.operation,
      schemaHash: entry.schemaHash,
      searchable: [entry.name, entry.text, entry.id, entry.operation].join('\n').toLowerCase(),
    }));
    const known = appName(manifest.appSlug);
    return {
      slug: manifest.appSlug,
      name: known === manifest.appSlug ? manifest.title : known,
      steps: [
        ...manifest.triggers.map(item => step('event', item, item.eventName)),
        ...manifest.queries.map(item => step('lookup', item, item.connectToolName ?? item.toolOrOperation)),
        ...manifest.actions.map(item => step('action', item, item.connectToolName ?? item.toolOrOperation)),
      ],
      unavailableOptionalSteps,
    };
  });
}

export function findAppSteps(apps: readonly AppSteps[], query: string, kind: StepKind | '') {
  const needle = query.trim().toLowerCase();
  return apps.flatMap(app => {
    const wholeApp = app.name.toLowerCase().includes(needle);
    const hits = app.steps.filter(
      step => (!kind || step.kind === kind) && (wholeApp || step.searchable.includes(needle)),
    );
    const optionalHits = app.unavailableOptionalSteps.filter(
      step => (!kind || step.kind === kind) && (wholeApp || step.searchable.includes(needle)),
    );
    return hits.length || optionalHits.length ? [{ ...app, hits, optionalHits }] : [];
  });
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function stepSummary(steps: readonly AppStep[]): string {
  return STEP_KINDS.map(({ kind }) => plural(steps.filter(step => step.kind === kind).length, kind)).join(', ');
}

const ARCHWAY_APPS = new Set<string>(DEFAULT_STUDIO_MANIFESTS.map(manifest => manifest.appSlug));

/**
 * Whether the organization has the app, as far as Console's answer can tell. Console lists an app
 * that is on only for stores to owners and admins, so for others a missing app says nothing.
 */
export function appStatus(
  slug: string,
  frame: FrameConsole | 'unavailable' | 'none' | undefined,
): { readonly on: boolean; readonly words: string } | undefined {
  if (typeof frame !== 'object' || !ARCHWAY_APPS.has(slug)) return undefined;
  const app = frame.apps.find(entry => entry.slug === slug);
  if (app) return { on: true, words: onWords(app.storeIds, frame.stores) };
  return frame.org.role === 'owner' || frame.org.role === 'admin' ? { on: false, words: 'Not turned on' } : undefined;
}

/** "On", or the stores an app is on in when those are not all of them. */
function onWords(on: FrameConsole['apps'][number]['storeIds'], stores: FrameConsole['stores']): string {
  if (!on.length || on.length >= stores.length) return 'On';
  const only = on.length === 1 ? stores.find(store => store.id === on[0]) : undefined;
  return `On in ${only?.name ?? plural(on.length, 'store')}`;
}
