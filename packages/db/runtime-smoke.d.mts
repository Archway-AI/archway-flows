import type { Pool } from 'pg';

export function runSmoke(pool: Pool, tempPool: Pool): Promise<void>;
