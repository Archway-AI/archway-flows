import { schemaAllowsScalarKey, schemaAllowsType } from '@archwayai/flows-config';
import { computeToolDigest, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import type { JsonSchema } from '../components/SchemaForm';
import type { StudioNode } from './types';

const CURSOR_INPUT_KEYS = [
  'starting_after',
  'start_cursor',
  'cursor',
  'after',
  'page_token',
  'next_page_token',
  'next_cursor',
  'since',
  'updated_since',
  'offset',
] as const;

const CURSOR_OUTPUT_KEYS = [
  'next_cursor',
  'cursor',
  'next_page_token',
  'next_offset',
  'next',
  'after',
] as const;

const NON_RECORD_ID_KEYS = new Set([
  'user_id',
  'author_id',
  'owner_id',
  'creator_id',
  'account_id',
  'customer_id',
  'org_id',
]);

const PRIMARY_IDENTITY_KEYS = new Set(['id', 'uuid', 'guid']);

const SECONDARY_DEDUPE_KEYS = new Set([
  'ts',
  'key',
  'number',
  'row_number',
  'identifier',
]);

const NON_DATA_ARRAY_KEYS = new Set([
  'warnings',
  'errors',
  'notices',
  'diagnostics',
  'debug',
  'metadata',
  'meta',
]);

function isSafePollSegment(segment: string): boolean {
  return (
    segment.length >= 1 &&
    segment.length <= 64 &&
    segment !== '__proto__' &&
    segment !== 'prototype' &&
    segment !== 'constructor' &&
    /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(segment)
  );
}

const STRING_ARG_DEFAULTS: Record<string, string> = {
  channel: '#general',
  repo: 'owner/repo',
  team_id: 'team_1',
  project_key: 'OPS',
  view_name: 'recent_events',
  base_id: 'app_1',
  table_name: 'Records',
  database_id: 'db_1',
  spreadsheet_id: 'sheet_1',
  range: 'A1:Z100',
  feed_id: 'feed_1',
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function selectUniqueKey(keys: readonly string[]): DedupeKeyResolution | undefined {
  if (keys.length === 1) return { kind: 'selected', key: keys[0]! };
  if (keys.length > 1) return { kind: 'ambiguous' };
  return undefined;
}

function defaultForRequiredArg(key: string, prop: JsonSchema | undefined): unknown {
  if (!prop) return STRING_ARG_DEFAULTS[key] ?? key;
  if (prop.default !== undefined) return structuredClone(prop.default);
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return structuredClone(prop.enum[0]);
  switch (prop.type) {
    case 'string':
      return STRING_ARG_DEFAULTS[key] ?? key;
    case 'integer':
    case 'number':
      return typeof prop.minimum === 'number' ? prop.minimum : 1;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object':
      return {};
    default:
      return STRING_ARG_DEFAULTS[key] ?? key;
  }
}

export interface InferredPollToolConfig {
  readonly itemsPath?: string;
  readonly dedupeKeyPath?: string;
  readonly cursorParam?: string;
  readonly cursorPath?: string;
  readonly defaultArgs: Record<string, unknown>;
}

function isStrictArraySchema(schema: unknown): boolean {
  if (!isObjectRecord(schema) || !schemaAllowsType(schema, 'array')) return false;
  const rawType = schema.type;
  return rawType === 'array' || (Array.isArray(rawType) && rawType.length === 1 && rawType[0] === 'array');
}

function isDeclaredArraySchema(schema: unknown): boolean {
  if (!isObjectRecord(schema) || !schemaAllowsType(schema, 'array')) return false;
  const rawType = schema.type;
  return rawType === 'array' || (Array.isArray(rawType) && rawType.includes('array'));
}

function toWorkerDedupeKey(value: unknown): string | null {
  if (typeof value === 'string') return [...value].length >= 1 ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return Object.is(value, -0) ? '-0.0' : String(value);
  return null;
}

function fitsDeclaredType(value: unknown, rec: Record<string, unknown>): boolean {
  if (rec.type === undefined) return true;
  const types = Array.isArray(rec.type) ? rec.type : [rec.type];
  return types.some(t => {
    if (t === 'null') return value === null;
    if (t === 'boolean') return typeof value === 'boolean';
    if (t === 'string') return typeof value === 'string';
    if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
    if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (t === 'array') return Array.isArray(value);
    if (t === 'object') return isObjectRecord(value);
    return false;
  });
}

function isStrictObjectSchema(schema: unknown): boolean {
  if (!isObjectRecord(schema) || !schemaAllowsType(schema, 'object')) return false;
  const rawType = schema.type;
  return rawType === 'object' || (Array.isArray(rawType) && rawType.length === 1 && rawType[0] === 'object');
}

interface ExactDecimal {
  readonly coeff: bigint;
  readonly exp: number;
}

function parseExactDecimal(value: number): ExactDecimal | null {
  if (!Number.isFinite(value)) return null;
  if (value === 0) return { coeff: 0n, exp: 0 };
  const s = value.toString().toLowerCase();
  const [mant = '', expStr] = s.split('e');
  const exp = expStr ? Number(expStr) : 0;
  const neg = mant.startsWith('-');
  const unsigned = neg ? mant.slice(1) : mant;
  const [intPart = '', fracPart = ''] = unsigned.split('.');
  const digits = `${intPart}${fracPart}`;
  const totalExp = exp - fracPart.length;
  if (!/^\d+$/.test(digits) || Math.abs(totalExp) > 400) return null;
  return { coeff: BigInt(digits) * (neg ? -1n : 1n), exp: totalExp };
}

function floorDivBig(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}

function ceilDivBig(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a > 0n ? q + 1n : q;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x;
}

function exactDecimalFloor(d: ExactDecimal): bigint {
  if (d.exp >= 0) return d.coeff * 10n ** BigInt(d.exp);
  return floorDivBig(d.coeff, 10n ** BigInt(-d.exp));
}

function exactDecimalCeil(d: ExactDecimal): bigint {
  if (d.exp >= 0) return d.coeff * 10n ** BigInt(d.exp);
  return ceilDivBig(d.coeff, 10n ** BigInt(-d.exp));
}

function isMultipleOf(value: number, step: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return true;
  const dVal = parseExactDecimal(value);
  const dStep = parseExactDecimal(step);
  if (!dVal || !dStep || dStep.coeff <= 0n) return true;
  const minExp = Math.min(dVal.exp, dStep.exp);
  if (Math.max(dVal.exp, dStep.exp) - minExp > 700) return true;
  const v = dVal.coeff * 10n ** BigInt(dVal.exp - minExp);
  const s = dStep.coeff * 10n ** BigInt(dStep.exp - minExp);
  return v % s === 0n;
}

function enumValueFitsBounds(value: unknown, rec: Record<string, unknown>): boolean {
  if (!fitsDeclaredType(value, rec)) return false;
  if (typeof value === 'string') {
    const len = [...value].length;
    if (typeof rec.minLength === 'number' && len < rec.minLength) return false;
    if (typeof rec.maxLength === 'number' && len > rec.maxLength) return false;
  } else if (typeof value === 'number') {
    if (typeof rec.minimum === 'number') {
      if (rec.exclusiveMinimum === true ? value <= rec.minimum : value < rec.minimum) return false;
    }
    if (typeof rec.maximum === 'number') {
      if (rec.exclusiveMaximum === true ? value >= rec.maximum : value > rec.maximum) return false;
    }
    if (typeof rec.exclusiveMinimum === 'number' && value <= rec.exclusiveMinimum) return false;
    if (typeof rec.exclusiveMaximum === 'number' && value >= rec.exclusiveMaximum) return false;
    if (typeof rec.multipleOf === 'number' && rec.multipleOf > 0 && !isMultipleOf(value, rec.multipleOf)) return false;
  }
  return true;
}

function isSingletonDedupeSchema(schema: unknown): boolean {
  if (!isObjectRecord(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (Object.hasOwn(rec, 'const')) return true;
  if (Array.isArray(rec.enum)) {
    const distinctKeys = new Set<string>();
    for (const v of rec.enum) {
      if (!enumValueFitsBounds(v, rec)) continue;
      const key = toWorkerDedupeKey(v);
      if (key !== null) distinctKeys.add(key);
    }
    if (distinctKeys.size <= 1) return true;
  }

  if (schemaAllowsType(rec, 'string', true)) return false;

  const allowsNumber = schemaAllowsType(rec, 'number');
  const allowsInt = schemaAllowsType(rec, 'integer');
  if (!allowsNumber && !allowsInt) return false;

  const rawMin = typeof rec.minimum === 'number' && Number.isFinite(rec.minimum) ? rec.minimum : undefined;
  const rawMax = typeof rec.maximum === 'number' && Number.isFinite(rec.maximum) ? rec.maximum : undefined;
  const min = rec.exclusiveMinimum === true ? undefined : rawMin;
  const max = rec.exclusiveMaximum === true ? undefined : rawMax;
  const exMin = rec.exclusiveMinimum === true
    ? rawMin
    : typeof rec.exclusiveMinimum === 'number' && Number.isFinite(rec.exclusiveMinimum)
      ? rec.exclusiveMinimum
      : undefined;
  const exMax = rec.exclusiveMaximum === true
    ? rawMax
    : typeof rec.exclusiveMaximum === 'number' && Number.isFinite(rec.exclusiveMaximum)
      ? rec.exclusiveMaximum
      : undefined;
  const step = typeof rec.multipleOf === 'number' && Number.isFinite(rec.multipleOf) && rec.multipleOf > 0 ? rec.multipleOf : undefined;

  if (allowsNumber) {
    const lo = min !== undefined && exMin !== undefined ? Math.max(min, exMin) : (min ?? exMin);
    const hi = max !== undefined && exMax !== undefined ? Math.min(max, exMax) : (max ?? exMax);
    if (lo === undefined || hi === undefined) return false;
    const loEx = exMin !== undefined && (min === undefined || exMin >= min);
    const hiEx = exMax !== undefined && (max === undefined || exMax <= max);
    if (lo > hi || (lo === hi && (loEx || hiEx))) return true;
    if (lo === hi) return true;
    if (step !== undefined) {
      const dLo = parseExactDecimal(lo);
      const dHi = parseExactDecimal(hi);
      const dStep = parseExactDecimal(step);
      if (dLo && dHi && dStep && dStep.coeff > 0n) {
        const minExp = Math.min(dLo.exp, dHi.exp, dStep.exp);
        const maxExp = Math.max(dLo.exp, dHi.exp, dStep.exp);
        if (maxExp - minExp <= 700) {
          const L = dLo.coeff * 10n ** BigInt(dLo.exp - minExp);
          const H = dHi.coeff * 10n ** BigInt(dHi.exp - minExp);
          const S = dStep.coeff * 10n ** BigInt(dStep.exp - minExp);
          const kFirst = loEx ? floorDivBig(L, S) + 1n : ceilDivBig(L, S);
          const kLast = hiEx ? ceilDivBig(H, S) - 1n : floorDivBig(H, S);
          if (kFirst >= kLast) return true;
        }
      }
    }
    return false;
  }

  const dMin = min !== undefined ? parseExactDecimal(min) : null;
  const dExMin = exMin !== undefined ? parseExactDecimal(exMin) : null;
  const dMax = max !== undefined ? parseExactDecimal(max) : null;
  const dExMax = exMax !== undefined ? parseExactDecimal(exMax) : null;
  const loFromMin = dMin ? exactDecimalCeil(dMin) : undefined;
  const loFromEx = dExMin ? exactDecimalFloor(dExMin) + 1n : undefined;
  const hiFromMax = dMax ? exactDecimalFloor(dMax) : undefined;
  const hiFromEx = dExMax ? exactDecimalCeil(dExMax) - 1n : undefined;
  const lo = loFromMin !== undefined && loFromEx !== undefined ? (loFromMin > loFromEx ? loFromMin : loFromEx) : (loFromMin ?? loFromEx);
  const hi = hiFromMax !== undefined && hiFromEx !== undefined ? (hiFromMax < hiFromEx ? hiFromMax : hiFromEx) : (hiFromMax ?? hiFromEx);
  if (lo === undefined || hi === undefined) return false;
  if (lo >= hi) return true;
  if (step !== undefined) {
    const dStep = parseExactDecimal(step);
    if (dStep && dStep.coeff > 0n) {
      const intStep =
        dStep.exp >= 0
          ? dStep.coeff * 10n ** BigInt(dStep.exp)
          : dStep.coeff / gcdBig(dStep.coeff, 10n ** BigInt(-dStep.exp));
      if (intStep > 0n && ceilDivBig(lo, intStep) >= floorDivBig(hi, intStep)) return true;
    }
  }
  return false;
}

const OPAQUE_SCHEMA_KEYWORDS = [
  'pattern',
  'not',
  'anyOf',
  'oneOf',
  'allOf',
  'if',
  'then',
  'else',
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
  'patternProperties',
  'dependentSchemas',
  'dependentRequired',
  'dependencies',
  'propertyNames',
  'unevaluatedProperties',
  'prefixItems',
  'contains',
  'minContains',
  'maxContains',
  'additionalItems',
  'unevaluatedItems',
  'minProperties',
  'maxProperties',
] as const;

function hasOpaqueConstraint(schema: unknown): boolean {
  if (!isObjectRecord(schema)) return false;
  return (
    OPAQUE_SCHEMA_KEYWORDS.some(keyword => schema[keyword] !== undefined) ||
    isObjectRecord(schema.additionalProperties)
  );
}

function hasOpaqueContainerConstraint(schema: unknown): boolean {
  if (!isObjectRecord(schema)) return false;
  return hasOpaqueConstraint(schema) || Object.hasOwn(schema, 'const') || schema.enum !== undefined;
}

function isNonEmptyScalarLiteral(value: unknown): boolean {
  return toWorkerDedupeKey(value) !== null;
}

function isNonNullScalarKey(schema: unknown): boolean {
  if (!isObjectRecord(schema) || !schemaAllowsScalarKey(schema) || isSingletonDedupeSchema(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (Array.isArray(rec.enum)) {
    const validChoices = rec.enum.filter(v => enumValueFitsBounds(v, rec));
    return validChoices.length > 1 && validChoices.every(isNonEmptyScalarLiteral);
  }
  if (rec.type === undefined) return false;
  const types = Array.isArray(rec.type) ? rec.type : [rec.type];
  return types.length > 0 && types.every(t => t === 'string' || t === 'integer' || t === 'number');
}

function isGuaranteedNonEmptyScalarKey(schema: unknown): boolean {
  if (!isNonNullScalarKey(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (Array.isArray(rec.enum)) return true;
  const types = Array.isArray(rec.type) ? rec.type : [rec.type];
  if (!types.includes('string')) return true;
  return typeof rec.minLength === 'number' && rec.minLength >= 1;
}

type DedupeKeyResolution =
  | { readonly kind: 'selected'; readonly key: string }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'none' };

function isRecordIdentifierKey(key: string): boolean {
  return (
    PRIMARY_IDENTITY_KEYS.has(key) ||
    (key.endsWith('_id') && !NON_RECORD_ID_KEYS.has(key)) ||
    SECONDARY_DEDUPE_KEYS.has(key)
  );
}

function resolveSafeDedupeKey(itemSchema: JsonSchema | undefined): DedupeKeyResolution {
  if (!itemSchema || !isStrictObjectSchema(itemSchema)) return { kind: 'none' };
  if (hasOpaqueContainerConstraint(itemSchema)) return { kind: 'ambiguous' };
  const itemRec = itemSchema as Record<string, unknown>;
  const isClosedObject = itemRec.additionalProperties === false;
  const itemProps = isObjectRecord(itemSchema.properties) ? itemSchema.properties : {};
  const propKeys = Object.keys(itemProps);
  if (propKeys.length === 0) {
    return isClosedObject ? { kind: 'none' } : { kind: 'ambiguous' };
  }
  const requiredList = Array.isArray(itemSchema.required) ? itemSchema.required : [];
  if (
    !isClosedObject &&
    requiredList.some(
      k => typeof k === 'string' && !Object.hasOwn(itemProps, k) && isSafePollSegment(k) && isRecordIdentifierKey(k),
    )
  ) {
    return { kind: 'ambiguous' };
  }
  const requiredSet = new Set(requiredList);

  const usableKeys = propKeys.filter(
    k => isSafePollSegment(k) && schemaAllowsScalarKey(itemProps[k]) && !isSingletonDedupeSchema(itemProps[k]),
  );
  if (usableKeys.length === 0) return isClosedObject ? { kind: 'none' } : { kind: 'ambiguous' };

  const primaryUsable = usableKeys.filter(k => PRIMARY_IDENTITY_KEYS.has(k));
  const domainUsable = usableKeys.filter(k => k.endsWith('_id') && !NON_RECORD_ID_KEYS.has(k));
  const secondaryUsable = usableKeys.filter(k => SECONDARY_DEDUPE_KEYS.has(k));
  const hasAnyRecordId = primaryUsable.length > 0 || domainUsable.length > 0 || secondaryUsable.length > 0;

  const hasOpaquePrimary = primaryUsable.some(k => hasOpaqueConstraint(itemProps[k]));
  const hasOpaqueDomain = domainUsable.some(k => hasOpaqueConstraint(itemProps[k]));
  const hasOpaqueSecondary = secondaryUsable.some(k => hasOpaqueConstraint(itemProps[k]));

  const safeRequiredKeys = usableKeys.filter(
    k => requiredSet.has(k) && isNonNullScalarKey(itemProps[k]) && !hasOpaqueConstraint(itemProps[k]),
  );
  const primarySafe = safeRequiredKeys.filter(k => PRIMARY_IDENTITY_KEYS.has(k));
  const domainSafe = safeRequiredKeys.filter(k => k.endsWith('_id') && !NON_RECORD_ID_KEYS.has(k));
  const secondarySafe = safeRequiredKeys.filter(k => SECONDARY_DEDUPE_KEYS.has(k));

  if (hasOpaquePrimary) return { kind: 'ambiguous' };

  const guaranteedPrimaryRes = selectUniqueKey(primarySafe.filter(k => isGuaranteedNonEmptyScalarKey(itemProps[k])));
  if (guaranteedPrimaryRes) return guaranteedPrimaryRes;

  if (primaryUsable.some(k => !primarySafe.includes(k))) return { kind: 'ambiguous' };

  const guaranteedDomainKeys = domainSafe.filter(k => isGuaranteedNonEmptyScalarKey(itemProps[k]));
  const guaranteedSecondaryKeys = secondarySafe.filter(k => isGuaranteedNonEmptyScalarKey(itemProps[k]));

  if (primarySafe.length > 0) {
    if (
      guaranteedDomainKeys.length > 0 ||
      guaranteedSecondaryKeys.length > 0 ||
      hasOpaqueDomain ||
      hasOpaqueSecondary
    ) {
      return { kind: 'ambiguous' };
    }
    return selectUniqueKey(primarySafe)!;
  }

  if (hasOpaqueDomain) return { kind: 'ambiguous' };
  const guaranteedDomainRes = selectUniqueKey(guaranteedDomainKeys);
  if (guaranteedDomainRes) return guaranteedDomainRes;
  if (domainUsable.some(k => !domainSafe.includes(k))) return { kind: 'ambiguous' };

  if (domainSafe.length > 0) {
    if (guaranteedSecondaryKeys.length > 0 || hasOpaqueSecondary) return { kind: 'ambiguous' };
    return selectUniqueKey(domainSafe)!;
  }

  if (hasOpaqueSecondary) return { kind: 'ambiguous' };
  const guaranteedSecondaryRes = selectUniqueKey(guaranteedSecondaryKeys);
  if (guaranteedSecondaryRes) return guaranteedSecondaryRes;
  if (secondaryUsable.some(k => !secondarySafe.includes(k))) return { kind: 'ambiguous' };

  if (secondarySafe.length > 0) return selectUniqueKey(secondarySafe)!;

  return hasAnyRecordId || !isClosedObject ? { kind: 'ambiguous' } : { kind: 'none' };
}

function isPollableArraySchema(schema: unknown): boolean {
  if (!isDeclaredArraySchema(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (rec.items === undefined) return true;
  if (!schemaAllowsType(rec.items, 'object')) return false;
  if (isObjectRecord(rec.items) && Array.isArray(rec.items.type) && rec.items.type.includes('null')) {
    return false;
  }
  return true;
}

function isAutoSelectableArraySchema(schema: unknown): boolean {
  if (!isStrictArraySchema(schema)) return false;
  const rec = schema as Record<string, unknown>;
  return isObjectRecord(rec.items) && isStrictObjectSchema(rec.items);
}

function isAmbiguousRecordArrayCandidate(def: unknown): boolean {
  if (def === true) return true;
  if (!isObjectRecord(def)) return false;
  if (!schemaAllowsType(def, 'array')) return false;
  if (hasOpaqueContainerConstraint(def)) return true;
  if (isStrictArraySchema(def)) {
    const rec = def as Record<string, unknown>;
    if (rec.items === undefined || rec.items === true || Array.isArray(rec.items)) return true;
    if (isObjectRecord(rec.items)) {
      if (!schemaAllowsType(rec.items, 'object')) return false;
      if (hasOpaqueContainerConstraint(rec.items)) return true;
      if (Array.isArray(rec.items.type) && rec.items.type.includes('null')) return false;
      return true;
    }
    return false;
  }
  return def.type === undefined;
}

function isSingleRecordLookupTool(
  inSchema: JsonSchema | undefined,
  outSchema: JsonSchema | undefined,
): boolean {
  if (!inSchema || !outSchema || !schemaAllowsType(outSchema, 'object') || isPollableArraySchema(outSchema)) {
    return false;
  }
  const inProps = isObjectRecord(inSchema.properties) ? inSchema.properties : {};
  const outProps = isObjectRecord(outSchema.properties) ? outSchema.properties : {};
  const inRequired = Array.isArray(inSchema.required) ? inSchema.required : [];
  const outRequired = new Set(Array.isArray(outSchema.required) ? outSchema.required : []);
  const inRequiredSet = new Set(inRequired);
  const hasCursorIn = CURSOR_INPUT_KEYS.some(
    k => Object.hasOwn(inProps, k) && !inRequiredSet.has(k) && schemaAllowsType(inProps[k], 'string', true),
  );
  const hasCursorOut = CURSOR_OUTPUT_KEYS.some(
    k => Object.hasOwn(outProps, k) && schemaAllowsScalarKey(outProps[k]),
  );
  if (hasCursorIn && hasCursorOut) return false;
  return inRequired.some(
    key =>
      typeof key === 'string' &&
      (key === 'id' || key.endsWith('_id')) &&
      outRequired.has(key) &&
      Object.hasOwn(outProps, key) &&
      schemaAllowsScalarKey(outProps[key]),
  );
}

export function isPollableConnectTool(tool: PinnedConnectToolDescriptor): boolean {
  if (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint === true) {
    return false;
  }
  const inSchema = isObjectRecord(tool.inputSchema) ? (tool.inputSchema as JsonSchema) : undefined;
  const outSchema = isObjectRecord(tool.outputSchema) ? (tool.outputSchema as JsonSchema) : undefined;
  if (!outSchema) return false;
  if (isSingleRecordLookupTool(inSchema, outSchema)) return false;
  if (isPollableArraySchema(outSchema)) return true;
  if (!schemaAllowsType(outSchema, 'object')) return false;
  const outProps = isObjectRecord(outSchema.properties) ? outSchema.properties : {};
  return Object.entries(outProps).some(([key, def]) => isSafePollSegment(key) && isPollableArraySchema(def));
}

export function inferPollToolConfig(tool: PinnedConnectToolDescriptor): InferredPollToolConfig {
  const inSchema = isObjectRecord(tool.inputSchema) ? (tool.inputSchema as JsonSchema) : undefined;
  const outSchema = isObjectRecord(tool.outputSchema) ? (tool.outputSchema as JsonSchema) : undefined;
  const inProps = isObjectRecord(inSchema?.properties) ? inSchema.properties : {};
  const outProps = isObjectRecord(outSchema?.properties) ? outSchema.properties : {};

  let itemsPath: string | undefined;
  let dedupeKeyPath: string | undefined;
  if (isSingleRecordLookupTool(inSchema, outSchema) || (outSchema && hasOpaqueContainerConstraint(outSchema))) {
    itemsPath = undefined;
    dedupeKeyPath = undefined;
  } else if (outSchema && isAutoSelectableArraySchema(outSchema)) {
    itemsPath = '$';
    const rootItemSchema = isObjectRecord(outSchema.items) ? (outSchema.items as JsonSchema) : undefined;
    const rootRes = resolveSafeDedupeKey(rootItemSchema);
    dedupeKeyPath = rootRes.kind === 'selected' ? rootRes.key : undefined;
  } else if (outSchema && isStrictObjectSchema(outSchema)) {
    const itemSchemaOf = (def: unknown): JsonSchema | undefined =>
      isObjectRecord(def) && isObjectRecord(def.items) ? (def.items as JsonSchema) : undefined;
    const hasDeclaredRequired = Array.isArray(outSchema.required);
    const outRequiredSet = new Set(hasDeclaredRequired ? outSchema.required! : []);
    const dataArrayCandidates: Array<{
      readonly key: string;
      readonly autoSelectable: boolean;
      readonly resolution: DedupeKeyResolution;
    }> = [];
    for (const [key, def] of Object.entries(outProps)) {
      if (
        !isSafePollSegment(key) ||
        NON_DATA_ARRAY_KEYS.has(key.toLowerCase()) ||
        (hasDeclaredRequired && !outRequiredSet.has(key))
      ) {
        continue;
      }
      if (isAutoSelectableArraySchema(def)) {
        const resolution: DedupeKeyResolution = hasOpaqueContainerConstraint(def)
          ? { kind: 'ambiguous' }
          : resolveSafeDedupeKey(itemSchemaOf(def));
        dataArrayCandidates.push({ key, autoSelectable: true, resolution });
      } else if (isAmbiguousRecordArrayCandidate(def)) {
        dataArrayCandidates.push({ key, autoSelectable: false, resolution: { kind: 'ambiguous' } });
      }
    }
    const outRec = outSchema as Record<string, unknown> | undefined;
    if (hasDeclaredRequired && outRec && outRec.additionalProperties !== false) {
      for (const reqKey of outSchema!.required!) {
        if (
          typeof reqKey === 'string' &&
          !Object.hasOwn(outProps, reqKey) &&
          isSafePollSegment(reqKey) &&
          !NON_DATA_ARRAY_KEYS.has(reqKey.toLowerCase())
        ) {
          dataArrayCandidates.push({ key: reqKey, autoSelectable: false, resolution: { kind: 'ambiguous' } });
        }
      }
    }
    const autoSelectableArrays = dataArrayCandidates.filter(entry => entry.autoSelectable);
    const recordCandidates = dataArrayCandidates.filter(entry => entry.resolution.kind !== 'none');
    let best: { readonly key: string; readonly resolution: DedupeKeyResolution } | undefined;
    if (dataArrayCandidates.length === 1 && autoSelectableArrays.length === 1) {
      best = autoSelectableArrays[0];
    } else if (
      recordCandidates.length === 1 &&
      recordCandidates[0]!.autoSelectable &&
      recordCandidates[0]!.resolution.kind === 'selected'
    ) {
      best = recordCandidates[0];
    }
    itemsPath = best?.key;
    dedupeKeyPath = best?.resolution.kind === 'selected' ? best.resolution.key : undefined;
  }

  const requiredArgs = Array.isArray(inSchema?.required) ? inSchema.required : [];
  const requiredSet = new Set(requiredArgs);

  const canInferObjectCursor = Boolean(
    outSchema && isStrictObjectSchema(outSchema) && !hasOpaqueContainerConstraint(outSchema),
  );
  const cursorIn = CURSOR_INPUT_KEYS.find(
    k => Object.hasOwn(inProps, k) && !requiredSet.has(k) && schemaAllowsType(inProps[k], 'string', true),
  );
  const cursorOut = canInferObjectCursor
    ? CURSOR_OUTPUT_KEYS.find(k => Object.hasOwn(outProps, k) && schemaAllowsScalarKey(outProps[k]))
    : undefined;
  const hasCursorPair = Boolean(cursorIn && cursorOut);

  const defaultArgs: Record<string, unknown> = {};
  for (const key of requiredArgs) {
    if (hasCursorPair && key === cursorIn) continue;
    defaultArgs[key] = defaultForRequiredArg(key, inProps[key]);
  }

  return {
    ...(itemsPath ? { itemsPath } : {}),
    ...(dedupeKeyPath ? { dedupeKeyPath } : {}),
    ...(hasCursorPair && cursorIn ? { cursorParam: cursorIn } : {}),
    ...(hasCursorPair && cursorOut ? { cursorPath: cursorOut } : {}),
    defaultArgs,
  };
}

export function buildPollArgsSchema(
  tool: PinnedConnectToolDescriptor | undefined,
  cursorParam?: string,
): JsonSchema | undefined {
  if (!tool || !isObjectRecord(tool.inputSchema)) return undefined;
  const raw = tool.inputSchema as JsonSchema;
  const props = isObjectRecord(raw.properties) ? raw.properties : {};
  const filteredProps: Record<string, JsonSchema> = {};
  for (const [key, def] of Object.entries(props)) {
    if (cursorParam && key === cursorParam) continue;
    filteredProps[key] = def;
  }
  if (Object.keys(filteredProps).length === 0) return undefined;
  const required = Array.isArray(raw.required)
    ? raw.required.filter(k => !cursorParam || k !== cursorParam)
    : undefined;
  return {
    ...raw,
    type: 'object',
    properties: filteredProps,
    ...(required ? { required } : {}),
  };
}

export function sanitizePollArgs(raw: unknown, cursorParam?: string): Record<string, unknown> {
  if (!isObjectRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (cursorParam && key === cursorParam) continue;
    if (value === undefined) continue;
    out[key] = value;
  }
  return out;
}

export function buildConnectPollTriggerNode(
  node: StudioNode,
  tool: PinnedConnectToolDescriptor,
): StudioNode {
  const inferred = inferPollToolConfig(tool);
  const nextSource: Record<string, unknown> = {
    kind: 'connect_tool',
    sideEffects: 'none',
    tool: tool.name,
    schemaHash:
      typeof tool.schemaHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(tool.schemaHash)
        ? tool.schemaHash
        : computeToolDigest(tool),
    ...(inferred.cursorParam ? { cursorParam: inferred.cursorParam } : {}),
    ...(Object.keys(inferred.defaultArgs).length > 0 ? { args: inferred.defaultArgs } : {}),
  };
  const nextNode: StudioNode = {
    ...node,
    source: nextSource,
  };
  if (inferred.itemsPath) nextNode.itemsPath = inferred.itemsPath;
  else delete nextNode.itemsPath;
  if (inferred.dedupeKeyPath) nextNode.dedupeKeyPath = inferred.dedupeKeyPath;
  else delete nextNode.dedupeKeyPath;
  if (inferred.cursorPath) nextNode.cursorPath = inferred.cursorPath;
  else delete nextNode.cursorPath;
  return nextNode;
}
