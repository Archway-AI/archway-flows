import { canonicalizeJson, scanRawSecrets } from '@archwayai/flows-config';
import { derivePersistedPinState, recordPinIdentity, withPersistedPins, type PinIdentityLedger } from './test-path';
import type { StudioDataSource, StudioFlow, StudioObservedNodeMetadata } from './types';
import { captureNodeObservationIdentity, nodeIdentityMatches } from './upstream-schema';

export const RESERVED_PIN_NODE_IDS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type PinIdentities = ReadonlyMap<string, StudioObservedNodeMetadata>;

export function findStaleHttpPinIds(
  candidate: StudioFlow,
  identities: PinIdentities,
  baselineFlow: Pick<StudioFlow, 'nodes'>,
): string[] {
  const pins = candidate.pinData;
  if (!pins) return [];
  const stale: string[] = [];
  for (const node of candidate.nodes) {
    if (node.type !== 'http_request' || !Object.hasOwn(pins, node.id)) continue;
    const baselineNode = baselineFlow.nodes.find(entry => entry.id === node.id);
    const reference = identities.get(node.id) ?? (baselineNode ? captureNodeObservationIdentity(baselineNode) : undefined);
    if (reference && !nodeIdentityMatches(node, reference)) stale.push(node.id);
  }
  return stale;
}

export interface PinSyncWrite {
  nodeId: string;
  payload: unknown | null;
}

function pinsDiffer(left: unknown, right: unknown): boolean {
  try {
    return canonicalizeJson(left) !== canonicalizeJson(right);
  } catch {
    return true;
  }
}

export function planPinSync(input: {
  latestPins: Readonly<Record<string, unknown>> | undefined;
  serverPins: Readonly<Record<string, unknown>>;
  savedNodeIds: ReadonlySet<string>;
  suppressedNodeIds?: ReadonlySet<string> | undefined;
}): PinSyncWrite[] {
  const latestPins: Record<string, unknown> = {};
  for (const [nodeId, value] of Object.entries(input.latestPins ?? {})) {
    if (input.suppressedNodeIds?.has(nodeId)) continue;
    Object.defineProperty(latestPins, nodeId, { value, enumerable: true, writable: true, configurable: true });
  }
  const writes: PinSyncWrite[] = [];
  for (const nodeId of new Set([...Object.keys(input.serverPins), ...Object.keys(latestPins)])) {
    const hasLatest = Object.hasOwn(latestPins, nodeId);
    const hasServer = Object.hasOwn(input.serverPins, nodeId);
    if (!hasLatest && hasServer) {
      writes.push({ nodeId, payload: null });
      continue;
    }
    if (!hasLatest || !input.savedNodeIds.has(nodeId)) continue;
    const changed = !hasServer || pinsDiffer(latestPins[nodeId], input.serverPins[nodeId]);
    if (changed && scanRawSecrets(latestPins[nodeId]).length === 0) {
      writes.push({ nodeId, payload: latestPins[nodeId] });
    }
  }
  return writes;
}

export async function reconcileServerPins(input: {
  serverPins: Readonly<Record<string, unknown>> | null;
  refreshServerPins: () => Promise<Readonly<Record<string, unknown>> | undefined>;
  readLatestPins: () => Readonly<Record<string, unknown>> | undefined;
  savedNodeIds: ReadonlySet<string>;
  suppressedNodeIds?: ReadonlySet<string> | undefined;
}): Promise<{ serverPins: Record<string, unknown>; refreshed: boolean; writes: PinSyncWrite[] }> {
  const refreshed = input.serverPins === null;
  const serverPins = structuredClone(
    (input.serverPins === null ? await input.refreshServerPins() : input.serverPins) ?? {},
  ) as Record<string, unknown>;
  return {
    serverPins,
    refreshed,
    writes: planPinSync({
      latestPins: input.readLatestPins(),
      serverPins,
      savedNodeIds: input.savedNodeIds,
      suppressedNodeIds: input.suppressedNodeIds,
    }),
  };
}

export async function readServerPinStore(
  dataSource: Pick<StudioDataSource, 'getFlow' | 'getServerPinData'>,
  slug: string,
): Promise<Record<string, unknown>> {
  const pins = dataSource.getServerPinData
    ? await dataSource.getServerPinData(slug)
    : (await dataSource.getFlow(slug)).pinData;
  return structuredClone(pins ?? {}) as Record<string, unknown>;
}

export function writeServerPinEntry(target: Record<string, unknown> | null, nodeId: string, payload: unknown | null): void {
  if (target === null) return;
  if (payload === null) {
    delete target[nodeId];
    return;
  }
  Object.defineProperty(target, nodeId, {
    value: structuredClone(payload),
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export async function applyPinSyncWrites(input: {
  slug: string;
  writes: readonly PinSyncWrite[];
  setPinData: (slug: string, nodeId: string, payload: unknown | null) => Promise<unknown>;
  serverPins: Record<string, unknown>;
  isActive: () => boolean;
  markServerPinsUnknown?: () => void;
}): Promise<number> {
  let applied = 0;
  for (const write of input.writes) {
    if (RESERVED_PIN_NODE_IDS.has(write.nodeId) || !input.isActive()) continue;
    try {
      await input.setPinData(input.slug, write.nodeId, write.payload === null ? null : structuredClone(write.payload));
    } catch (reason) {
      input.markServerPinsUnknown?.();
      throw reason;
    }
    writeServerPinEntry(input.serverPins, write.nodeId, write.payload);
    applied += 1;
  }
  return applied;
}

export function listOrphanPinIds(flow: Pick<StudioFlow, 'trigger' | 'nodes' | 'pinData'>): string[] {
  const nodeIds = new Set([flow.trigger.id, ...flow.nodes.map(node => node.id)]);
  return Object.keys(flow.pinData ?? {}).filter(nodeId => !nodeIds.has(nodeId));
}

export function pruneOrphanPins(flow: StudioFlow): StudioFlow {
  const orphans = listOrphanPinIds(flow);
  if (orphans.length === 0) return flow;
  const pinData: Record<string, unknown> = {};
  for (const [nodeId, value] of Object.entries(flow.pinData ?? {})) {
    if (orphans.includes(nodeId)) continue;
    Object.defineProperty(pinData, nodeId, { value, enumerable: true, writable: true, configurable: true });
  }
  const { pinData: _previous, ...rest } = flow;
  return Object.keys(pinData).length > 0 ? { ...rest, pinData } : rest;
}

export function applyLocalPin(flow: StudioFlow, nodeId: string, payload: unknown | null): StudioFlow {
  const nextPinData: Record<string, unknown> = { ...(flow.pinData ?? {}) };
  if (payload === null) {
    delete nextPinData[nodeId];
  } else {
    Object.defineProperty(nextPinData, nodeId, {
      value: structuredClone(payload),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const { pinData: _previous, ...rest } = flow;
  return Object.keys(nextPinData).length > 0 ? { ...rest, pinData: nextPinData } : rest;
}

export function commitLocalPin(input: {
  flow: StudioFlow;
  nodeId: string;
  payload: unknown | null;
  ledger: PinIdentityLedger;
}): StudioFlow {
  const { flow, nodeId, payload } = input;
  if (RESERVED_PIN_NODE_IDS.has(nodeId)) throw new Error('Reserved node ID');
  if (nodeId !== flow.trigger.id && !flow.nodes.some(node => node.id === nodeId)) {
    throw new Error(`Node ${nodeId} is not part of this automation.`);
  }
  if (payload !== null && scanRawSecrets(payload).length > 0) {
    throw new Error('Raw secrets are forbidden in fixture data.');
  }
  const node = flow.nodes.find(entry => entry.id === nodeId);
  if (payload !== null && node?.type === 'http_request') {
    recordPinIdentity(input.ledger, nodeId, payload, captureNodeObservationIdentity(node));
  }
  return applyLocalPin(flow, nodeId, payload);
}

export async function reportPinPersistence(
  commit: () => Promise<unknown>,
  report: (message: string) => void,
  fallback: string,
): Promise<boolean> {
  try {
    await commit();
    return true;
  } catch (reason) {
    report(reason instanceof Error && reason.message ? reason.message : fallback);
    return false;
  }
}

export interface AdoptedPinState {
  serverPins: Record<string, unknown> | null;
  pinnedIdentities: Map<string, StudioObservedNodeMetadata>;
  ledger: PinIdentityLedger;
  baselineFlow: StudioFlow;
}

export function adoptPersistedPinState(
  next: StudioFlow,
  priorServerPins: Readonly<Record<string, unknown>> | null,
  options: { pinsAuthoritative: boolean; embeddedPins?: Readonly<Record<string, unknown>> | undefined },
  priorLedger?: PinIdentityLedger,
): AdoptedPinState {
  const derived = derivePersistedPinState(next, priorLedger, options.embeddedPins);
  if (options.pinsAuthoritative) return { ...derived, baselineFlow: next };
  if (priorServerPins === null) {
    return { serverPins: null, pinnedIdentities: derived.pinnedIdentities, ledger: derived.ledger, baselineFlow: next };
  }
  const serverPins = structuredClone(priorServerPins) as Record<string, unknown>;
  return {
    serverPins,
    pinnedIdentities: derived.pinnedIdentities,
    ledger: derived.ledger,
    baselineFlow: withPersistedPins(next, serverPins),
  };
}

export function adoptSavedPinState(
  saved: StudioFlow,
  prior: { serverPins: Record<string, unknown> | null; ledger: PinIdentityLedger },
  pinsPersistedSeparately: boolean,
): { serverPins: Record<string, unknown> | null; ledger: PinIdentityLedger } {
  if (pinsPersistedSeparately) return prior;
  const derived = derivePersistedPinState(saved, prior.ledger);
  return { serverPins: derived.serverPins, ledger: derived.ledger };
}
