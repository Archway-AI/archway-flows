#!/usr/bin/env node
import { chmodSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sealCredentials,
  unsealCredentials,
  type CredentialsKdf,
  type SidecarCredentialsPayload,
} from './credentials-store.js';

export interface SealCliResult {
  readonly outPath: string;
  readonly kdf: CredentialsKdf;
  readonly envKeyCount: number;
  readonly secretCount: number;
}

export interface ParsedSealArgs {
  readonly help: boolean;
  readonly inPath?: string;
  readonly outPath?: string;
  readonly keyEnvName: string;
  readonly kdf?: CredentialsKdf;
  readonly verifyOnly: boolean;
}

const USAGE = [
  'Usage:',
  '  archway-commerce-mcp-seal --in <plaintext.json> --out <vault.enc.json> [--key-env COMMERCE_MCP_MASTER_KEY] [--kdf raw|scrypt]',
  '  archway-commerce-mcp-seal <plaintext.json> <vault.enc.json>',
  '',
  'Reads the master key from COMMERCE_MCP_MASTER_KEY (or --key-env) and writes a mode-0600 AES-256-GCM envelope.',
  'Pass --verify to verify an existing encrypted vault file without printing plaintext secrets.',
].join('\n');

export function parseSealArgs(argv: readonly string[]): ParsedSealArgs {
  let inPath: string | undefined;
  let outPath: string | undefined;
  let keyEnvName = 'COMMERCE_MCP_MASTER_KEY';
  let kdf: CredentialsKdf | undefined;
  let verifyOnly = false;
  let help = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      continue;
    } else if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--in' || arg === '-i') {
      inPath = argv[++i];
    } else if (arg === '--out' || arg === '-o') {
      outPath = argv[++i];
    } else if (arg === '--key-env') {
      keyEnvName = argv[++i] ?? '';
    } else if (arg === '--kdf') {
      const val = argv[++i];
      if (val !== 'raw' && val !== 'scrypt') {
        throw new Error('--kdf must be "raw" or "scrypt"');
      }
      kdf = val;
    } else if (arg === '--verify') {
      verifyOnly = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}"\n\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }

  if (!inPath && positional[0]) inPath = positional[0];
  if (!outPath && positional[1]) outPath = positional[1];

  return {
    help,
    ...(inPath !== undefined ? { inPath } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    keyEnvName,
    ...(kdf !== undefined ? { kdf } : {}),
    verifyOnly,
  };
}

export function runSealCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): SealCliResult {
  const { help, inPath, outPath, keyEnvName, kdf, verifyOnly } = parseSealArgs(argv);
  if (help) {
    throw new Error(USAGE);
  }

  const masterKey = env[keyEnvName]?.trim();
  if (!masterKey) {
    throw new Error(`Environment variable ${keyEnvName} is required`);
  }

  if (verifyOnly) {
    const target = inPath ?? outPath;
    if (!target) throw new Error(`Missing vault file path for --verify\n\n${USAGE}`);
    const parsedEnvelope = JSON.parse(readFileSync(target, 'utf8')) as { kdf?: CredentialsKdf };
    const decrypted = unsealCredentials(parsedEnvelope, masterKey);
    const envKeyCount = Object.keys(decrypted).filter(k => k !== 'secrets').length;
    const secretCount = decrypted.secrets ? Object.keys(decrypted.secrets).length : 0;
    return {
      outPath: target,
      kdf: parsedEnvelope.kdf ?? 'raw',
      envKeyCount,
      secretCount,
    };
  }

  if (!inPath || !outPath) {
    throw new Error(`Both input and output paths are required\n\n${USAGE}`);
  }

  const rawJson = inPath === '-' ? readFileSync(0, 'utf8') : readFileSync(inPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Input credentials file must contain valid JSON');
  }

  const envelope = sealCredentials(parsed as SidecarCredentialsPayload, masterKey, kdf ? { kdf } : {});
  writeFileSync(outPath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(outPath, 0o600);

  const decrypted = unsealCredentials(envelope, masterKey);
  const envKeyCount = Object.keys(decrypted).filter(k => k !== 'secrets').length;
  const secretCount = decrypted.secrets ? Object.keys(decrypted.secrets).length : 0;

  return {
    outPath,
    kdf: envelope.kdf,
    envKeyCount,
    secretCount,
  };
}

function isDirectExecution(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  try {
    const parsed = parseSealArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    const res = runSealCli(process.argv.slice(2), process.env);
    process.stdout.write(
      `${JSON.stringify({ ok: true, file: res.outPath, kdf: res.kdf, envKeys: res.envKeyCount, secrets: res.secretCount })}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
