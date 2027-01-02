/**
 * Canonical execution limits and governance helpers shared across the
 * TypeScript validator, simulator, agent-worker, and Flows Studio inspector.
 * Kept aligned with `crates/flows-kernel/src/validate.rs` and
 * `crates/flows-worker/src/workflow/{agent,agent_loop,llm}.rs`.
 */

export const AGENT_ALLOWED_TASK_QUEUES = ['flows-agent'] as const;
export const AGENT_DEFAULT_TASK_QUEUE = 'flows-agent' as const;
export type AgentTaskQueue = (typeof AGENT_ALLOWED_TASK_QUEUES)[number];

export const AGENT_EXECUTION_LIMITS = {
  maxTools: 64,
  minSteps: 1,
  maxSteps: 25,
  minTimeoutMs: 100,
  maxTimeoutMs: 300_000,
  minTotalTokens: 1,
  maxTotalTokens: 250_000,
  minOutputTokens: 1,
  maxOutputTokens: 250_000,
  minToolOutputBytes: 1,
  maxToolOutputBytes: 524_288,
  minToolCallsPerTurn: 1,
  maxToolCallsPerTurn: 16,
  minTemperature: 0,
  maxTemperature: 2,
  maxModelChars: 128,
  allowedTaskQueues: AGENT_ALLOWED_TASK_QUEUES,
  defaultTaskQueue: AGENT_DEFAULT_TASK_QUEUE,
} as const;

export const AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS = 256 as const;

/**
 * Runtime instruction length limit (Unicode code points after ECMAScript trimming)
 * enforced by `crates/flows-worker/src/workflow/llm.rs` (`MAX_INSTRUCTION_CHARS`).
 */
export const STANDALONE_LLM_INSTRUCTIONS_MAX_CODE_POINTS = 100_000 as const;

export const AGENT_LOOP_EXECUTION_LIMITS = {
  maxInstructionCodePoints: 16_000,
  maxInstructionChars: 16_000,
  maxTools: 32,
  maxStopPhraseCodePoints: AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS,
  maxStopPhraseChars: AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS,
  minTurns: 1,
  maxTurns: 25,
  minTokens: 512,
  maxTokens: 200_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 300_000,
  minToolOutputBytes: 1,
  maxToolOutputBytes: 524_288,
  minTemperature: 0,
  maxTemperature: 2,
  maxModelChars: 128,
  allowedTaskQueues: AGENT_ALLOWED_TASK_QUEUES,
  defaultTaskQueue: AGENT_DEFAULT_TASK_QUEUE,
} as const;

const ASCII_CONTROL_CHAR = /[\x00-\x1f\x7f]/;

/**
 * Validates `taskQueue` on `agent` and `agent_loop` nodes.
 * Matches `crates/flows-worker/src/workflow/{agent,agent_loop}.rs`.
 */
export function isValidAgentTaskQueue(value: unknown): value is AgentTaskQueue {
  return typeof value === 'string' && value === AGENT_DEFAULT_TASK_QUEUE;
}

/**
 * Validates `model` on `agent` and `agent_loop` nodes using ECMAScript
 * whitespace semantics (U+FEFF trimmed/rejected, U+0085 preserved) while
 * rejecting ASCII control characters and overly long values.
 */
export function isValidAgentModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !ASCII_CONTROL_CHAR.test(value) &&
    Array.from(value).length <= AGENT_EXECUTION_LIMITS.maxModelChars
  );
}

/**
 * Validates a string `stopCondition` phrase on `agent_loop` nodes using
 * ECMAScript whitespace trimming and Unicode code-point counting (1..=256).
 */
export function isValidAgentLoopStopPhrase(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Array.from(value).length <= AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS
  );
}

/**
 * Exact runtime condition under which `crates/flows-worker/src/workflow/llm.rs`
 * (`writes_requested` + `side_effects` guard) rejects direct native `llm`
 * dispatch on an `agent` or `agent_loop` node with `LLM_NATIVE_TOOLS_UNSUPPORTED`.
 */
export function isNativeLlmBlockedByGovernance(node: Record<string, unknown>): boolean {
  if (node.allowGovernedWrites === true) return true;
  if (Object.hasOwn(node, 'warrantRef') && node.warrantRef !== undefined) return true;
  if (Object.hasOwn(node, 'warrant') && node.warrant !== undefined) return true;
  if (
    typeof node.warrants === 'object' &&
    node.warrants !== null &&
    !Array.isArray(node.warrants) &&
    Object.keys(node.warrants as Record<string, unknown>).length > 0
  ) {
    return true;
  }
  if (node.mutationPolicy === 'warrant_required') return true;
  if (typeof node.sideEffects === 'string' && node.sideEffects !== 'none') return true;
  return false;
}

/**
 * Studio inspector predicate for governed `agent` / `agent_loop` nodes where
 * direct native `llm` configuration must be disabled so execution routes
 * through the governed `agent-worker`.
 */
export function isStudioGovernedAgentNode(node: Record<string, unknown>): boolean {
  if (isNativeLlmBlockedByGovernance(node)) return true;
  if (typeof node.approvalId === 'string' && node.approvalId.trim().length > 0) return true;
  return false;
}
