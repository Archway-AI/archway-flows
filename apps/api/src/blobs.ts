import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const MAX_BLOB_BYTES = 5 * 1024 * 1024;
const MAX_ORG_WITH_HEX_FILENAME = 40;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const COMPACT_DIGEST_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface BlobRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly orgId: string;
  readonly storageKey: string;
}

export interface BlobRefEnvelope {
  readonly $blobRef: BlobRef;
}

export interface BlobStorePort {
  put(orgId: string, bytes: Uint8Array): Promise<BlobRef>;
  get(orgId: string, digest: string): Promise<Buffer | null>;
}

function sha256Bytes(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

function compactDigest(digest: Buffer): string {
  return digest.toString('base64url');
}

export function isValidBlobDigest(digest: string): boolean {
  return HEX_64_RE.test(digest) || COMPACT_DIGEST_RE.test(digest);
}

export function computeBlobRef(orgId: string, bytes: Uint8Array): BlobRef {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error('Invalid orgId');
  }
  const digest = sha256Bytes(bytes);
  if (orgId.length <= MAX_ORG_WITH_HEX_FILENAME) {
    const sha256 = digest.toString('hex');
    return {
      sha256,
      bytes: bytes.byteLength,
      orgId,
      storageKey: `${sha256}.blob`,
    };
  }
  return {
    sha256: compactDigest(digest),
    bytes: bytes.byteLength,
    orgId,
    storageKey: 'v1',
  };
}

export function blobStorageDigest(orgId: string, digest: string): string | null {
  if (!ORG_ID_RE.test(orgId) || !isValidBlobDigest(digest)) return null;
  const hex = HEX_64_RE.test(digest);
  if (orgId.length <= MAX_ORG_WITH_HEX_FILENAME) return hex ? digest : Buffer.from(digest, 'base64url').toString('hex');
  return hex ? compactDigest(Buffer.from(digest, 'hex')) : digest;
}

function matchesDigest(bytes: Uint8Array, expectedDigest: string): boolean {
  const digest = sha256Bytes(bytes);
  if (HEX_64_RE.test(expectedDigest)) {
    return digest.toString('hex') === expectedDigest;
  }
  if (COMPACT_DIGEST_RE.test(expectedDigest)) {
    return compactDigest(digest) === expectedDigest;
  }
  return false;
}

export function decodeStrictBase64Blob(encoded: string, maxBytes = MAX_BLOB_BYTES): Buffer | null {
  if (!encoded || encoded.length > Math.ceil((maxBytes * 4) / 3) + 4) return null;
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.byteLength < 1 || decoded.byteLength > maxBytes) return null;
  if (decoded.toString('base64') !== encoded) return null;
  return decoded;
}

export class InMemoryBlobStore implements BlobStorePort {
  private readonly store = new Map<string, Buffer>();
  private totalBytes = 0;
  private readonly maxTotalBytes: number;

  constructor(maxTotalBytes = 64 * 1024 * 1024) {
    this.maxTotalBytes = maxTotalBytes;
  }

  async put(orgId: string, bytes: Uint8Array): Promise<BlobRef> {
    if (!ORG_ID_RE.test(orgId)) throw new Error('Invalid orgId');
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_BLOB_BYTES) {
      throw new Error('Blob size out of bounds');
    }
    const ref = computeBlobRef(orgId, bytes);
    const key = `${orgId}:${ref.sha256}`;
    if (!this.store.has(key)) {
      if (this.totalBytes + bytes.byteLength > this.maxTotalBytes) {
        throw new Error('Blob store capacity exceeded');
      }
      this.store.set(key, Buffer.from(bytes));
      this.totalBytes += bytes.byteLength;
    }
    return ref;
  }

  async get(orgId: string, digest: string): Promise<Buffer | null> {
    if (!ORG_ID_RE.test(orgId) || !isValidBlobDigest(digest)) return null;
    const found = this.store.get(`${orgId}:${digest}`);
    if (!found) return null;
    if (!matchesDigest(found, digest)) return null;
    return Buffer.from(found);
  }
}

export class LocalDiskBlobStore implements BlobStorePort {
  private readonly root: string;
  private readonly maxBytes: number;

  constructor(root: string, maxBytes = MAX_BLOB_BYTES) {
    this.root = root;
    this.maxBytes = maxBytes;
  }

  private async checkedOrgDir(orgId: string, create: boolean): Promise<string | null> {
    const dirName = sha256Bytes(orgId).toString('hex');
    if (create) {
      const targetDir = join(this.root, dirName);
      const created = await mkdir(targetDir, { recursive: true, mode: 0o2770 });
      if (created !== undefined) {
        await chmod(targetDir, 0o2770).catch(() => {});
      }
    }
    let realRoot: string;
    try {
      realRoot = await realpath(this.root);
    } catch {
      return null;
    }
    const candidate = join(realRoot, dirName);
    let stat;
    try {
      stat = await lstat(candidate);
    } catch {
      return null;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const realCandidate = await realpath(candidate);
    if (realCandidate !== candidate) return null;
    if (create && (stat.mode & 0o2770) !== 0o2770) {
      await chmod(candidate, 0o2770).catch(() => {});
    }
    return candidate;
  }

  async put(orgId: string, bytes: Uint8Array): Promise<BlobRef> {
    if (!ORG_ID_RE.test(orgId)) throw new Error('Invalid orgId');
    if (bytes.byteLength < 1 || bytes.byteLength > this.maxBytes) {
      throw new Error('Blob size out of bounds');
    }
    const ref = computeBlobRef(orgId, bytes);
    const orgDir = await this.checkedOrgDir(orgId, true);
    if (!orgDir) throw new Error('Invalid blob storage directory');
    const targetPath = join(orgDir, `${ref.sha256}.blob`);
    const tmpPath = join(orgDir, `.${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
    const handle = await open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    try {
      await handle.writeFile(bytes);
      if (process.platform !== 'win32') await handle.chmod(0o640);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await rename(tmpPath, targetPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
    return ref;
  }

  async get(orgId: string, digest: string): Promise<Buffer | null> {
    if (!ORG_ID_RE.test(orgId) || !isValidBlobDigest(digest)) return null;
    const orgDir = await this.checkedOrgDir(orgId, false);
    if (!orgDir) return null;
    const filePath = join(orgDir, `${digest}.blob`);
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await open(filePath, openFlags);
    } catch {
      return null;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > this.maxBytes) return null;
      const data = await handle.readFile();
      if (data.byteLength !== stat.size || !matchesDigest(data, digest)) return null;
      return data;
    } finally {
      await handle.close();
    }
  }

  async remove(orgId: string, digest: string): Promise<boolean> {
    if (!ORG_ID_RE.test(orgId) || !isValidBlobDigest(digest)) return false;
    const orgDir = await this.checkedOrgDir(orgId, false);
    if (!orgDir) return false;
    try {
      await unlink(join(orgDir, `${digest}.blob`));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
}
