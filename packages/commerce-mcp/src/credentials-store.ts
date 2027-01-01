import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isObject } from '@archwayai/flows-extensions';
import type { CredentialBrokerEntry } from './types.js';

export const CREDENTIALS_ENVELOPE_VERSION = 1 as const;
export const CREDENTIALS_ENVELOPE_ALG = 'aes-256-gcm' as const;
export const CREDENTIALS_ENVELOPE_AAD = 'archway.commerce-mcp.credentials.v1';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROTECTED_VAULT_ENV_KEYS = new Set(['COMMERCE_MCP_CREDENTIALS_FILE', 'COMMERCE_MCP_MASTER_KEY']);
const CONNECT_REF_RE = /^connect:([a-z][a-z0-9_-]{1,62})\/(.+)$/;

export type CredentialsKdf = 'scrypt' | 'raw';

export interface EncryptedCredentialsEnvelope {
  readonly version: 1;
  readonly alg: 'aes-256-gcm';
  readonly kdf: CredentialsKdf;
  readonly salt?: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export interface VaultSecretEntry {
  readonly profileSlug?: string;
  readonly value: string;
  readonly allowedHosts: readonly string[];
}

export interface SidecarCredentialsPayload {
  readonly secrets?: Readonly<Record<string, VaultSecretEntry>>;
  readonly [envKey: string]: string | Readonly<Record<string, VaultSecretEntry>> | undefined;
}

export interface SealCredentialsOptions {
  readonly kdf?: CredentialsKdf;
}

export interface LoadedSidecarCredentials {
  readonly env: NodeJS.ProcessEnv;
  readonly vaultSecrets: readonly CredentialBrokerEntry[];
  readonly vaultFilePath?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function decodeStrictBase64(value: unknown, fieldName: string): Buffer {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) {
    throw new Error(`Invalid credentials envelope: "${fieldName}" must be valid base64`);
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) {
    throw new Error(`Invalid credentials envelope: "${fieldName}" must be canonical base64`);
  }
  return buf;
}

function parseRawMasterKey(masterKey: string): Buffer | null {
  const trimmed = masterKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  // 32 raw bytes encoded as standard base64 are always 43 base64 chars followed by '='
  if (/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_BYTES && decoded.toString('base64') === trimmed) {
      return decoded;
    }
  }
  return null;
}

function normalizeHostList(raw: unknown, keyLabel: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Vault secret "${keyLabel}" requires a non-empty allowedHosts array`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`Vault secret "${keyLabel}" allowedHosts entries must be non-empty strings`);
    }
    out.push(item.trim().toLowerCase().replace(/\.$/, ''));
  }
  return out;
}

function validateAndClonePayload(raw: unknown): SidecarCredentialsPayload {
  if (!isObject(raw)) {
    throw new Error('Credentials payload must be a JSON object');
  }
  const out: Record<string, string | Record<string, VaultSecretEntry>> = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Credentials payload contains forbidden key "${key}"`);
    }
    const val = raw[key];
    if (key === 'secrets') {
      if (val === undefined) continue;
      if (!isObject(val)) {
        throw new Error('Credentials payload "secrets" must be a JSON object');
      }
      const secretsOut: Record<string, VaultSecretEntry> = {};
      for (const secretKey of Object.keys(val)) {
        if (FORBIDDEN_KEYS.has(secretKey) || !secretKey.trim()) {
          throw new Error(`Credentials payload contains invalid secret key "${secretKey}"`);
        }
        const entry = val[secretKey];
        if (!isObject(entry)) {
          throw new Error(`Vault secret "${secretKey}" must be a JSON object`);
        }
        if (typeof entry.value !== 'string' || !entry.value.trim()) {
          throw new Error(`Vault secret "${secretKey}" requires a non-empty string value`);
        }
        const allowedHosts = normalizeHostList(entry.allowedHosts, secretKey);
        const profileSlug = typeof entry.profileSlug === 'string' && entry.profileSlug.trim()
          ? entry.profileSlug.trim()
          : undefined;
        secretsOut[secretKey.trim()] = {
          ...(profileSlug ? { profileSlug } : {}),
          value: entry.value,
          allowedHosts,
        };
      }
      out.secrets = secretsOut;
      continue;
    }
    if (val === undefined) continue;
    if (typeof val !== 'string') {
      throw new Error(`Credentials payload key "${key}" must be a string`);
    }
    out[key] = val;
  }
  return out as SidecarCredentialsPayload;
}

export function sealCredentials(
  payload: SidecarCredentialsPayload,
  masterKey: string,
  options: SealCredentialsOptions = {},
): EncryptedCredentialsEnvelope {
  if (typeof masterKey !== 'string' || masterKey.trim().length === 0) {
    throw new Error('COMMERCE_MCP_MASTER_KEY must be a non-empty string');
  }
  const validated = validateAndClonePayload(payload);
  const rawKey = parseRawMasterKey(masterKey);

  let kdf: CredentialsKdf;
  let key: Buffer;
  let salt: Buffer | undefined;

  if (options.kdf === 'raw') {
    if (!rawKey) {
      throw new Error('Master key must be 64 hex characters or 32-byte base64 when kdf is "raw"');
    }
    kdf = 'raw';
    key = rawKey;
  } else if (options.kdf === 'scrypt') {
    kdf = 'scrypt';
    salt = randomBytes(SALT_BYTES);
    key = scryptSync(masterKey, salt, KEY_BYTES, SCRYPT_OPTIONS);
  } else if (rawKey) {
    kdf = 'raw';
    key = rawKey;
  } else {
    kdf = 'scrypt';
    salt = randomBytes(SALT_BYTES);
    key = scryptSync(masterKey, salt, KEY_BYTES, SCRYPT_OPTIONS);
  }

  const iv = randomBytes(IV_BYTES);
  const plaintext = Buffer.from(JSON.stringify(validated), 'utf8');
  try {
    const cipher = createCipheriv(CREDENTIALS_ENVELOPE_ALG, key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(CREDENTIALS_ENVELOPE_AAD, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: CREDENTIALS_ENVELOPE_VERSION,
      alg: CREDENTIALS_ENVELOPE_ALG,
      kdf,
      ...(salt ? { salt: salt.toString('base64') } : {}),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export function unsealCredentials(
  envelope: unknown,
  masterKey: string,
): SidecarCredentialsPayload {
  if (typeof masterKey !== 'string' || masterKey.trim().length === 0) {
    throw new Error('COMMERCE_MCP_MASTER_KEY must be a non-empty string');
  }
  if (!isObject(envelope)) {
    throw new Error('Invalid credentials envelope: expected a JSON object');
  }
  if (envelope.version !== CREDENTIALS_ENVELOPE_VERSION) {
    throw new Error(`Unsupported credentials envelope version: ${String(envelope.version)}`);
  }
  if (envelope.alg !== CREDENTIALS_ENVELOPE_ALG) {
    throw new Error(`Unsupported credentials envelope algorithm: ${String(envelope.alg)}`);
  }
  if (envelope.kdf !== 'raw' && envelope.kdf !== 'scrypt') {
    throw new Error(`Unsupported credentials envelope kdf: ${String(envelope.kdf)}`);
  }

  const iv = decodeStrictBase64(envelope.iv, 'iv');
  if (iv.length !== IV_BYTES) {
    throw new Error(`Invalid credentials envelope: "iv" must be ${IV_BYTES} bytes`);
  }
  const tag = decodeStrictBase64(envelope.tag, 'tag');
  if (tag.length !== TAG_BYTES) {
    throw new Error(`Invalid credentials envelope: "tag" must be ${TAG_BYTES} bytes`);
  }
  const ciphertext = decodeStrictBase64(envelope.ciphertext, 'ciphertext');

  let key: Buffer;
  if (envelope.kdf === 'scrypt') {
    const salt = decodeStrictBase64(envelope.salt, 'salt');
    if (salt.length < SALT_BYTES) {
      throw new Error(`Invalid credentials envelope: "salt" must be at least ${SALT_BYTES} bytes`);
    }
    key = scryptSync(masterKey, salt, KEY_BYTES, SCRYPT_OPTIONS);
  } else {
    const rawKey = parseRawMasterKey(masterKey);
    if (!rawKey) {
      throw new Error('Failed to decrypt credentials vault: invalid master key format for raw envelope');
    }
    key = rawKey;
  }

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv(CREDENTIALS_ENVELOPE_ALG, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(CREDENTIALS_ENVELOPE_AAD, 'utf8'));
    decipher.setAuthTag(tag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt credentials vault: invalid master key or tampered envelope');
  } finally {
    key.fill(0);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decrypted.toString('utf8'));
  } catch {
    throw new Error('Decrypted credentials vault payload is not valid JSON');
  } finally {
    decrypted.fill(0);
  }
  return validateAndClonePayload(parsed);
}

export function loadSidecarCredentials(env: NodeJS.ProcessEnv = process.env): LoadedSidecarCredentials {
  const vaultFilePath = nonEmpty(env.COMMERCE_MCP_CREDENTIALS_FILE);
  if (!vaultFilePath) {
    return { env: { ...env }, vaultSecrets: [] };
  }

  const masterKey = nonEmpty(env.COMMERCE_MCP_MASTER_KEY);
  if (!masterKey) {
    throw new Error('COMMERCE_MCP_MASTER_KEY is required when COMMERCE_MCP_CREDENTIALS_FILE is set');
  }

  let rawFile: string;
  try {
    rawFile = readFileSync(vaultFilePath, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : 'READ_ERROR';
    throw new Error(`Unable to read COMMERCE_MCP_CREDENTIALS_FILE (${code})`);
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(rawFile);
  } catch {
    throw new Error('COMMERCE_MCP_CREDENTIALS_FILE does not contain valid JSON');
  }

  const payload = unsealCredentials(envelope, masterKey);
  const mergedEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(payload)) {
    if (key === 'secrets' || FORBIDDEN_KEYS.has(key) || PROTECTED_VAULT_ENV_KEYS.has(key)) continue;
    const vaultVal = payload[key];
    if (typeof vaultVal !== 'string' || !vaultVal.trim()) continue;
    // Precedence: explicit non-empty environment variables override vault values.
    if (nonEmpty(env[key]) === undefined) {
      mergedEnv[key] = vaultVal;
    }
  }

  const vaultSecrets: CredentialBrokerEntry[] = [];
  if (payload.secrets) {
    for (const [rawKey, entry] of Object.entries(payload.secrets)) {
      const connectMatch = CONNECT_REF_RE.exec(rawKey);
      if (connectMatch && !entry.profileSlug) {
        const parsedProfile = connectMatch[1]!;
        const parsedKey = connectMatch[2]!;
        vaultSecrets.push({
          profileSlug: parsedProfile,
          credentialKey: parsedKey,
          value: entry.value,
          allowedHosts: [...entry.allowedHosts],
        });
        vaultSecrets.push({
          credentialKey: rawKey,
          value: entry.value,
          allowedHosts: [...entry.allowedHosts],
        });
      } else {
        vaultSecrets.push({
          ...(entry.profileSlug ? { profileSlug: entry.profileSlug } : {}),
          credentialKey: rawKey,
          value: entry.value,
          allowedHosts: [...entry.allowedHosts],
        });
      }
    }
  }

  return {
    env: mergedEnv,
    vaultSecrets,
    vaultFilePath,
  };
}
