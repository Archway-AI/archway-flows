import type { createPool } from '../packages/db/dist/index.js';
type Pool = ReturnType<typeof createPool>;
type PoolClient = Pick<Pool, 'query'>;

interface Manifest {
  version: number;
  role: { name: string };
  owner: { name: string };
  memberships: unknown[];
  roleAccess: unknown[];
  database: { owner: string };
  schemas: unknown[];
  relations: unknown[];
  sequences: unknown[];
  columns: { schema: string; relation: string; name: string }[];
  routines: unknown[];
  defaults: unknown[];
}

export function readPrivileges(client: PoolClient, roles: { appRole: string; ownerRole?: string }): Promise<Manifest>;
export function assertPrivilegePolicy(manifest: Manifest): void;
export function serializePrivileges(manifest: Manifest): string;
export function comparePrivileges(actual: Manifest, expected: unknown): string[];
export function withFixture<T>(server: Pool, database: string, role: string, run: (pool: Pool) => Promise<T>, url: string): Promise<T>;
