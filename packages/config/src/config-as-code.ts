import { z } from 'zod';
import { canonicalizeJson, sha256Hex } from './canonical-json.js';
import { scanRawSecrets } from './secret-scanner.js';
import { PureTsFlowValidator, isValidFiveFieldCron, type FlowValidatorPort, type FlowValidationFinding, type FlowValidationResult } from './validator.js';

const slug = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/);
const scheduleSchema = z.object({ slug, flowSlug: slug, cron: z.string().min(5).max(128), timezone: z.string().min(1).max(64), overlapPolicy: z.enum(['skip', 'buffer', 'cancel']).optional(), enabled: z.boolean().optional() }).strict();
const resourcesSchema = z.object({ flows: z.array(z.unknown()), schedules: z.array(scheduleSchema).optional() }).strict();
const envelopeSchema = z.object({ schema: z.literal('archway.flows.config.v1'), schema_version: z.literal('1'), content_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(), resources: resourcesSchema }).strict();
export type FlowsConfigResources = z.infer<typeof resourcesSchema>;
export type FlowsConfigEnvelope = z.infer<typeof envelopeSchema>;
export type ConfigOperation = { resource: 'flow' | 'schedule'; action: 'create' | 'update' | 'delete'; slug: string };
export type ConfigUnmanaged = { resource: 'flow' | 'schedule'; slug: string };
export const FLOWS_CONFIG_SCHEMA_ID = 'archway.flows.config.v1' as const;
export const FLOWS_CONFIG_SCHEMA_VERSION = '1' as const;
export function computeFlowsConfigContentSha256(resources: FlowsConfigResources): string {
  return sha256Hex(canonicalizeJson({
    schema: FLOWS_CONFIG_SCHEMA_ID,
    schema_version: FLOWS_CONFIG_SCHEMA_VERSION,
    resources,
  }));
}
export function revisionFromSha256(sha: string): string { if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Invalid content digest'); return `cfg_${sha.slice(0, 16)}`; }
export function computePlanHash(plan: unknown): string { return sha256Hex(canonicalizeJson(plan)); }
export function validateFlowsConfig(rawInput: unknown, opts: { validator?: FlowValidatorPort; unchangedFlowValidator?: FlowValidatorPort; unchangedFlows?: ReadonlyMap<string, string>; existingFlowSlugs?: ReadonlySet<string> } = {}): FlowValidationResult {
  const findings: FlowValidationFinding[] = [];
  const add = (rule: string, path: string, message: string, severity: 'error' | 'warning' = 'error'): void => { findings.push({ rule, severity, path, message }); };
  try { canonicalizeJson(rawInput); } catch (e) { add('CONFIG_CANONICAL_JSON', '$', e instanceof Error ? e.message : 'Invalid JSON'); return { ok: false, findings }; }
  for (const f of scanRawSecrets(rawInput)) add('R10_NO_RAW_SECRETS', f.path, f.message);
  if (findings.length) return { ok: false, findings };
  const parsed = envelopeSchema.safeParse(rawInput);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) add('CONFIG_SCHEMA', '$.' + issue.path.join('.'), issue.message);
    return { ok: false, findings };
  }
  const { resources, content_sha256 } = parsed.data;
  try { if (content_sha256 !== undefined && computeFlowsConfigContentSha256(resources) !== content_sha256) add('CONFIG_CONTENT_SHA256', '$.content_sha256', 'Content digest does not match resources'); }
  catch (e) { add('CONFIG_CANONICAL_JSON', '$.resources', e instanceof Error ? e.message : 'Invalid JSON'); }
  const validator = opts.validator ?? new PureTsFlowValidator();
  const unchangedFlowValidator = opts.unchangedFlowValidator;
  const unchangedFlows = opts.unchangedFlows;
  const flowSlugs = new Set<string>();
  const pollFlowSlugs = new Set<string>();
  resources.flows.forEach((flow, index) => {
    let activeValidator = validator;
    if (
      unchangedFlowValidator &&
      unchangedFlows &&
      flow &&
      typeof flow === 'object' &&
      'slug' in flow &&
      typeof flow.slug === 'string'
    ) {
      const currentCanonical = unchangedFlows.get(flow.slug);
      if (currentCanonical !== undefined) {
        try {
          if (canonicalizeJson(flow) === currentCanonical) {
            activeValidator = unchangedFlowValidator;
          }
        } catch {
          activeValidator = validator;
        }
      }
    }
    const result = activeValidator.validateFlow(flow);
    if (!result.ok && !result.findings.some(f => f.severity === 'error')) add('FLOW_VALIDATOR_REJECTED', `$.resources.flows.${index}`, 'Flow validator rejected this definition');
    for (const f of result.findings) findings.push({ ...f, path: `$.resources.flows.${index}${f.path.startsWith('$') ? f.path.slice(1) : `.${f.path}`}` });
    if (flow && typeof flow === 'object' && 'slug' in flow && typeof flow.slug === 'string') {
      if (flowSlugs.has(flow.slug)) add('CONFIG_DUPLICATE_SLUG', `$.resources.flows.${index}.slug`, 'Duplicate flow slug');
      flowSlugs.add(flow.slug);
      const trig = (flow as Record<string, unknown>).trigger;
      if (trig && typeof trig === 'object' && (trig as Record<string, unknown>).type === 'poll') {
        pollFlowSlugs.add(flow.slug);
      }
    }
  });
  const scheduleSlugs = new Set<string>();
  for (const [i, schedule] of (resources.schedules ?? []).entries()) {
    if (scheduleSlugs.has(schedule.slug)) add('CONFIG_DUPLICATE_SLUG', `$.resources.schedules.${i}.slug`, 'Duplicate schedule slug');
    scheduleSlugs.add(schedule.slug);
    if (!isValidFiveFieldCron(schedule.cron)) add('CONFIG_INVALID_CRON', `$.resources.schedules.${i}.cron`, 'Schedule cron must be a valid 5-field cron expression');
    if (!flowSlugs.has(schedule.flowSlug) && !opts.existingFlowSlugs?.has(schedule.flowSlug)) add('CONFIG_SCHEDULE_FLOW', `$.resources.schedules.${i}.flowSlug`, 'Schedule references an unknown flow');
    if (pollFlowSlugs.has(schedule.flowSlug)) add('CONFIG_POLL_SCHEDULE_CONFLICT', `$.resources.schedules.${i}.flowSlug`, 'Poll flows manage their own poll schedule and cannot attach explicit schedules');
  }
  return { ok: !findings.some(f => f.severity === 'error'), findings };
}
export function buildFlowsConfigEnvelope(resources: FlowsConfigResources): FlowsConfigEnvelope {
  return { schema: 'archway.flows.config.v1', schema_version: '1', content_sha256: computeFlowsConfigContentSha256(resources), resources };
}
export function exportFlowsConfig(resources: FlowsConfigResources, _nowMs?: number): FlowsConfigEnvelope { return buildFlowsConfigEnvelope(resources); }
function getSlug(item: unknown): string {
  if (typeof item !== 'object' || item === null || !('slug' in item) || typeof item.slug !== 'string') throw new Error('Resource is missing slug');
  return item.slug;
}
export function diffConfigs(current: FlowsConfigResources, desired: FlowsConfigResources, opts: { prune?: boolean } = {}): { operations: ConfigOperation[]; unmanaged: ConfigUnmanaged[]; effective_resources: FlowsConfigResources } {
  const operations: ConfigOperation[] = []; const unmanaged: ConfigUnmanaged[] = [];
  function diff(resource: 'flow' | 'schedule', before: unknown[], after: unknown[]): unknown[] {
    const old = new Map(before.map(x => [getSlug(x), x])); const wanted = new Map(after.map(x => [getSlug(x), x]));
    const effective = new Map(wanted);
    for (const [s, value] of wanted) {
      if (!old.has(s)) operations.push({ resource, action: 'create', slug: s });
      else if (canonicalizeJson(old.get(s)) !== canonicalizeJson(value)) operations.push({ resource, action: 'update', slug: s });
    }
    for (const [s, value] of old) if (!wanted.has(s)) {
      if (opts.prune) operations.push({ resource, action: 'delete', slug: s });
      else { unmanaged.push({ resource, slug: s }); effective.set(s, value); }
    }
    return [...effective.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, v]) => v);
  }
  const flows = diff('flow', current.flows, desired.flows);
  const schedules = diff('schedule', current.schedules ?? [], desired.schedules ?? []);
  const compare = (a: { resource: string; slug: string }, b: { resource: string; slug: string }): number => {
    const left = `${a.resource}:${a.slug}`; const right = `${b.resource}:${b.slug}`;
    return left < right ? -1 : left > right ? 1 : 0;
  };
  operations.sort(compare);
  unmanaged.sort(compare);
  const effective_resources: FlowsConfigResources = { flows };
  if (schedules.length || desired.schedules !== undefined || current.schedules !== undefined) effective_resources.schedules = z.array(scheduleSchema).parse(schedules);
  return { operations, unmanaged, effective_resources };
}
export function planApply(currentResources: FlowsConfigResources, desiredInput: unknown, opts: { dryRun?: boolean; prune?: boolean; expectedRevision?: string; expectedPlanHash?: string; nowMs?: number; validator?: FlowValidatorPort; unchangedFlowValidator?: FlowValidatorPort } = {}) {
  const before_content_sha256 = computeFlowsConfigContentSha256(currentResources);
  const before_revision = revisionFromSha256(before_content_sha256);
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== before_revision) return { ok: false as const, conflict: true as const, code: 'REVISION_CONFLICT' as const, expected_revision: opts.expectedRevision, actual_revision: before_revision };
  const unchangedFlows = new Map<string, string>();
  for (const existing of currentResources.flows) {
    unchangedFlows.set(getSlug(existing), canonicalizeJson(existing));
  }
  const unchangedFlowValidator =
    opts.unchangedFlowValidator ??
    (opts.validator === undefined ? new PureTsFlowValidator({ allowLegacyPatterns: true }) : undefined);
  const validation = validateFlowsConfig(desiredInput, {
    validator: opts.validator,
    unchangedFlowValidator,
    unchangedFlows,
    existingFlowSlugs: opts.prune ? undefined : new Set(currentResources.flows.map(getSlug)),
  });
  if (!validation.ok) return { ok: false as const, conflict: false as const, code: 'VALIDATION_ERROR' as const, findings: validation.findings };
  const desired = envelopeSchema.parse(desiredInput).resources;
  const prune = opts.prune ?? false; const dry_run = opts.dryRun ?? true;
  const { operations, unmanaged, effective_resources } = diffConfigs(currentResources, desired, { prune });
  const effectiveFlowSlugs = new Set(effective_resources.flows.map(getSlug));
  const invalidSchedule = (effective_resources.schedules ?? []).find(schedule => !effectiveFlowSlugs.has(schedule.flowSlug));
  if (invalidSchedule) return { ok: false as const, conflict: false as const, code: 'VALIDATION_ERROR' as const, findings: [{ rule: 'CONFIG_SCHEDULE_FLOW', severity: 'error' as const, path: '$.resources.schedules', message: 'Schedule references an unknown flow' }] };
  const effectivePollFlowSlugs = new Set(
    effective_resources.flows
      .filter(f => f && typeof f === 'object' && 'trigger' in f && (f as { trigger?: { type?: unknown } }).trigger?.type === 'poll')
      .map(getSlug),
  );
  const pollConflictSchedule = (effective_resources.schedules ?? []).find(schedule => effectivePollFlowSlugs.has(schedule.flowSlug));
  if (pollConflictSchedule) return { ok: false as const, conflict: false as const, code: 'VALIDATION_ERROR' as const, findings: [{ rule: 'CONFIG_POLL_SCHEDULE_CONFLICT', severity: 'error' as const, path: '$.resources.schedules', message: 'Poll flows manage their own poll schedule and cannot attach explicit schedules' }] };
  const after_content_sha256 = computeFlowsConfigContentSha256(effective_resources);
  const after_revision = revisionFromSha256(after_content_sha256);
  const summary = { create: operations.filter(o => o.action === 'create').length, update: operations.filter(o => o.action === 'update').length, delete: operations.filter(o => o.action === 'delete').length };
  const risk = summary.delete ? 'high' : summary.update ? 'medium' : 'low';
  const plan_hash = computePlanHash({ before_content_sha256, after_content_sha256, operations, prune });
  if (opts.expectedPlanHash !== undefined && plan_hash !== opts.expectedPlanHash) return { ok: false as const, conflict: true as const, code: 'PLAN_HASH_MISMATCH' as const, expected_plan_hash: opts.expectedPlanHash, actual_plan_hash: plan_hash };
  return { ok: true as const, plan_hash, before_revision, after_revision, before_content_sha256, after_content_sha256, operations, unmanaged, summary, risk, dry_run, prune, has_changes: before_content_sha256 !== after_content_sha256, effective_resources };
}
