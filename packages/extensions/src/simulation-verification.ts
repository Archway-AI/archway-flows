export interface SimulationVerificationSummary {
  readonly liveProviderVerified: false;
  readonly simulatedDecisionPathVerified: boolean;
}

export interface SimulationVerificationStepInput {
  readonly nodeId?: string;
  readonly type?: string;
  readonly status?: string;
  readonly inconclusive?: boolean;
  readonly output?: unknown;
  readonly executionKind?: string;
  readonly execution_kind?: string;
}

export interface SimulationVerificationProvenanceInput {
  readonly inconclusive?: readonly string[] | boolean;
  readonly executed_external_writes?: number;
  readonly executedExternalWrites?: number;
  readonly externalCallsExecuted?: number;
  readonly steps?: readonly SimulationVerificationStepInput[];
}

export interface ComputeSimulationVerificationInput {
  readonly ok?: unknown;
  readonly finalStatus?: unknown;
  readonly error?: unknown;
  readonly steps?: readonly unknown[];
  readonly trace?: readonly unknown[];
  readonly provenance?: unknown;
  readonly provenance_summary?: unknown;
  readonly provenanceSummary?: unknown;
  readonly inconclusive?: unknown;
  readonly pinWarnings?: unknown;
  readonly executedExternalWrites?: unknown;
  readonly executed_external_writes?: unknown;
  readonly simulatedDecisionPathVerified?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasInconclusiveMarker(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

function hasNonZeroExternalWrites(value: unknown): boolean {
  if (value === undefined) return false;
  return typeof value !== 'number' || value !== 0;
}

function isCodeExecutionDisabledOutput(output: unknown): boolean {
  if (!isPlainRecord(output)) return false;
  return (
    output.codeExecutionDisabled === true ||
    output.reason === 'code_execution_disabled_in_public_playground'
  );
}

function hasUnverifiedStepGap(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (!isPlainRecord(entry)) continue;
    if (entry.status === 'failed') return true;
    if (entry.inconclusive === true) return true;
    if (isCodeExecutionDisabledOutput(entry.output)) return true;
  }
  return false;
}

/**
 * Computes canonical simulation verification flags shared across the CLI
 * (`archway-flows test --dry-run --strict`), HTTP API (`POST /v1/flows/:slug/simulate`),
 * and MCP control-plane (`archway_flows_simulate`).
 *
 * - `liveProviderVerified` is always `false` for offline dry-run/simulation.
 * - `simulatedDecisionPathVerified` is `true` iff the simulation succeeded with zero
 *   external writes, zero inconclusive branches/steps, zero shadowed `pinWarnings`,
 *   and zero code-execution-disabled or failed step gaps.
 */
export function computeSimulationVerificationSummary(
  input: ComputeSimulationVerificationInput | Record<string, unknown> | null | undefined,
): SimulationVerificationSummary {
  const unverified: SimulationVerificationSummary = {
    liveProviderVerified: false,
    simulatedDecisionPathVerified: false,
  };

  if (!isPlainRecord(input)) {
    return unverified;
  }

  if (input.ok !== true) {
    return unverified;
  }

  if (input.simulatedDecisionPathVerified === false) {
    return unverified;
  }

  if (typeof input.finalStatus === 'string' && input.finalStatus !== 'succeeded') {
    return unverified;
  }

  if (input.error !== undefined && input.error !== null && input.error !== '') {
    return unverified;
  }

  if (
    hasNonZeroExternalWrites(input.executedExternalWrites) ||
    hasNonZeroExternalWrites(input.executed_external_writes)
  ) {
    return unverified;
  }

  if (hasInconclusiveMarker(input.inconclusive)) {
    return unverified;
  }

  if (Array.isArray(input.pinWarnings) && input.pinWarnings.length > 0) {
    return unverified;
  }

  const provenanceObjects = [
    input.provenance,
    input.provenance_summary,
    input.provenanceSummary,
  ].filter(isPlainRecord);

  for (const prov of provenanceObjects) {
    if (hasInconclusiveMarker(prov.inconclusive)) {
      return unverified;
    }
    if (
      hasNonZeroExternalWrites(prov.executed_external_writes) ||
      hasNonZeroExternalWrites(prov.executedExternalWrites) ||
      hasNonZeroExternalWrites(prov.externalCallsExecuted)
    ) {
      return unverified;
    }
    if (hasUnverifiedStepGap(prov.steps)) {
      return unverified;
    }
  }

  if (hasUnverifiedStepGap(input.steps) || hasUnverifiedStepGap(input.trace)) {
    return unverified;
  }

  return {
    liveProviderVerified: false,
    simulatedDecisionPathVerified: true,
  };
}

export function attachSimulationVerificationSummary<T extends Record<string, unknown>>(
  result: T,
): T & SimulationVerificationSummary {
  const verification = computeSimulationVerificationSummary(result);
  return {
    ...result,
    liveProviderVerified: verification.liveProviderVerified,
    simulatedDecisionPathVerified: verification.simulatedDecisionPathVerified,
  };
}
