import pg from 'pg';
import { assertOpaqueCursorInputLength, assertOpaqueCursorLength } from '../http-client.js';
import { CommerceMcpError, type PostgresProviderConfig, type ToolCallContext } from '../types.js';
import type { ToolHandler } from './shopify.js';

const { Pool } = pg;

const SAFE_VIEW_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,62})?$/;
const MAX_SCHEMA_ROWS = 100;
const ROLLBACK_CLEANUP_TIMEOUT_MS = 250;

const FORBIDDEN_SQL_KEYWORDS = new Set([
  'insert',
  'update',
  'delete',
  'merge',
  'drop',
  'alter',
  'create',
  'truncate',
  'grant',
  'revoke',
  'copy',
  'call',
  'do',
  'execute',
  'prepare',
  'deallocate',
  'listen',
  'notify',
  'unlisten',
  'vacuum',
  'analyze',
  'cluster',
  'lock',
  'reindex',
  'refresh',
  'set',
  'reset',
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'discard',
  'load',
  'checkpoint',
  'comment',
  'into',
  'explain',
  'show',
]);

const FORBIDDEN_PG_FUNCTIONS = new Set([
  'pg_sleep',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'lo_import',
  'lo_export',
  'lo_unlink',
  'lo_create',
  'lo_open',
  'lo_put',
  'lo_from_bytea',
  'set_config',
  'dblink',
  'dblink_exec',
  'dblink_connect',
  'nextval',
  'setval',
]);

/**
 * Strip comments and neutralize quoted strings/identifiers so SQL structure can
 * be inspected safely without false positives in literals or bypasses in comments.
 * Rejects unclosed comments or string literals fail-closed.
 */
function stripSqlCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    // Block comment (PostgreSQL supports nested /* /* ... */ */)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth !== 0) {
        throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres query contains an unclosed block comment', {
          provider: 'postgres',
        });
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres query contains an unclosed string literal', {
          provider: 'postgres',
        });
      }
      out += " '' ";
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres query contains an unclosed identifier', {
          provider: 'postgres',
        });
      }
      out += ' "" ';
      continue;
    }

    // Dollar-quoted string literal ($tag$...$tag$)
    if (ch === '$') {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres query contains an unclosed dollar-quoted string', {
            provider: 'postgres',
          });
        }
        i = closeIdx + tag.length;
        out += " '' ";
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Strictly validates that SQL is a single read-only SELECT/WITH statement with
 * zero DDL/DML/multi-statement/locking/side-effecting constructs BEFORE sending
 * anything to PostgreSQL. Returns the statement stripped of a single trailing semicolon.
 */
export function assertReadOnlySelectSql(rawSql: string): string {
  if (typeof rawSql !== 'string' || !rawSql.trim()) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres SQL must be a non-empty SELECT/WITH query', {
      provider: 'postgres',
    });
  }
  if (/[\x00]/.test(rawSql)) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres SQL must not contain NUL bytes', {
      provider: 'postgres',
    });
  }

  const stripped = stripSqlCommentsAndLiterals(rawSql).trim();
  if (!stripped) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres SQL must contain a SELECT or WITH statement', {
      provider: 'postgres',
    });
  }

  // Allow at most one optional trailing semicolon; any other semicolon indicates multi-statement SQL.
  const withoutTrailingSemi = stripped.replace(/;\s*$/, '').trim();
  if (withoutTrailingSemi.includes(';')) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres multi-statement SQL is forbidden', {
      provider: 'postgres',
    });
  }

  const tokens = withoutTrailingSemi.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  if (tokens.length === 0) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres SQL must start with SELECT or WITH', {
      provider: 'postgres',
    });
  }

  const firstKeyword = tokens[0]!.toLowerCase();
  if (firstKeyword !== 'select' && firstKeyword !== 'with') {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      `postgres read-only connector only permits SELECT or WITH queries (rejected "${tokens[0]}")`,
      { provider: 'postgres' },
    );
  }

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (FORBIDDEN_SQL_KEYWORDS.has(lower)) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `postgres read-only connector rejected forbidden SQL keyword "${tok}"`,
        { provider: 'postgres' },
      );
    }
    if (FORBIDDEN_PG_FUNCTIONS.has(lower)) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `postgres read-only connector rejected forbidden function "${tok}"`,
        { provider: 'postgres' },
      );
    }
  }

  if (/\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b/i.test(withoutTrailingSemi)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      'postgres read-only connector rejected row-locking FOR UPDATE/SHARE clause',
      { provider: 'postgres' },
    );
  }

  // Strip at most one trailing semicolon ONLY when it is actual SQL (not inside a trailing comment).
  const trimmedRaw = rawSql.trim();
  const hasTrailingSqlSemi = /;\s*$/.test(stripped);
  return hasTrailingSqlSemi ? trimmedRaw.replace(/;\s*$/, '').trimEnd() : trimmedRaw;
}

function quoteSafeViewIdentifier(viewName: string): string {
  const trimmed = viewName.trim();
  if (!SAFE_VIEW_IDENTIFIER_RE.test(trimmed)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      `postgres view_name "${trimmed.slice(0, 64)}" must be a simple identifier or schema.view name`,
      { provider: 'postgres' },
    );
  }
  return trimmed
    .split('.')
    .map(part => `"${part}"`)
    .join('.');
}

function formatUpdatedAt(value: unknown): string | undefined {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 64);
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim().slice(0, 64);
  }
  return undefined;
}

export async function executeReadOnlySql(
  pool: pg.Pool,
  sql: string,
  params: readonly unknown[],
  ctx: Pick<ToolCallContext, 'signal' | 'timeoutMs' | 'maxResponseBytes'>,
): Promise<Record<string, unknown>[]> {
  const validatedSql = assertReadOnlySelectSql(sql);
  if (ctx.signal.aborted) {
    throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted before execution', {
      provider: 'postgres',
    });
  }

  const stmtTimeoutMs = Math.max(100, Math.min(Math.trunc(ctx.timeoutMs), 120_000));
  let client: pg.PoolClient;
  let connectSettled = false;
  let connectAborted = false;
  let lateClientDestroyed = false;
  const destroyLateClientOnce = (c: pg.PoolClient): void => {
    if (lateClientDestroyed) return;
    lateClientDestroyed = true;
    try {
      c.release(true);
    } catch {
      // Ignore release errors on teardown
    }
  };

  try {
    client = await new Promise<pg.PoolClient>((resolve, reject) => {
      let connectPromise: Promise<pg.PoolClient>;
      try {
        connectPromise = pool.connect();
      } catch {
        reject(
          new CommerceMcpError('UPSTREAM_NETWORK_ERROR', 'postgres failed to connect to configured read-only database', {
            provider: 'postgres',
          }),
        );
        return;
      }

      const onAbort = (): void => {
        if (connectSettled) return;
        connectSettled = true;
        connectAborted = true;
        reject(new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted while connecting', {
          provider: 'postgres',
        }));
      };

      if (ctx.signal.aborted) {
        onAbort();
      } else {
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }

      connectPromise.then(
        connectedClient => {
          ctx.signal.removeEventListener('abort', onAbort);
          if (connectSettled || connectAborted || ctx.signal.aborted) {
            connectSettled = true;
            connectAborted = true;
            destroyLateClientOnce(connectedClient);
            reject(new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted while connecting', {
              provider: 'postgres',
            }));
            return;
          }
          connectSettled = true;
          resolve(connectedClient);
        },
        () => {
          ctx.signal.removeEventListener('abort', onAbort);
          if (connectSettled) return;
          connectSettled = true;
          if (connectAborted || ctx.signal.aborted) {
            reject(new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted while connecting', {
              provider: 'postgres',
            }));
            return;
          }
          reject(
            new CommerceMcpError('UPSTREAM_NETWORK_ERROR', 'postgres failed to connect to configured read-only database', {
              provider: 'postgres',
            }),
          );
        },
      );
    });
  } catch (error) {
    if (error instanceof CommerceMcpError) throw error;
    throw new CommerceMcpError('UPSTREAM_NETWORK_ERROR', 'postgres failed to connect to configured read-only database', {
      provider: 'postgres',
    });
  }

  let released = false;
  const releaseOnce = (destroy: boolean): void => {
    if (released) return;
    released = true;
    try {
      client.release(destroy);
    } catch {
      // Ignore release errors on teardown
    }
  };

  if (ctx.signal.aborted) {
    releaseOnce(true);
    throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted before execution', {
      provider: 'postgres',
    });
  }

  const runAbortableQuery = async <R extends pg.QueryResultRow = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>> => {
    if (ctx.signal.aborted) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted', { provider: 'postgres' });
    }
    const queryPromise = values !== undefined
      ? client.query<R>(text, values)
      : client.query<R>(text);
    // Avoid unhandled rejection if the signal aborts and the client is destroyed mid-query.
    queryPromise.catch(() => {});
    return await new Promise<pg.QueryResult<R>>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted', { provider: 'postgres' }));
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      queryPromise.then(
        res => {
          ctx.signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        err => {
          ctx.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  };

  let inTransaction = false;
  let tryThrew = false;
  let timedOutOrAborted = false;
  try {
    await runAbortableQuery('BEGIN TRANSACTION READ ONLY');
    inTransaction = true;
    await runAbortableQuery(`SET LOCAL statement_timeout = ${stmtTimeoutMs}`);
    const result = await runAbortableQuery<Record<string, unknown>>(validatedSql, [...params]);

    const rows = Array.isArray(result.rows) ? result.rows : [];
    const approxBytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
    if (approxBytes > ctx.maxResponseBytes) {
      throw new CommerceMcpError('RESPONSE_TOO_LARGE', 'postgres query result exceeded byte limit', {
        provider: 'postgres',
      });
    }
    return rows;
  } catch (error) {
    tryThrew = true;
    if (error instanceof CommerceMcpError) {
      if (error.code === 'UPSTREAM_TIMEOUT') timedOutOrAborted = true;
      throw error;
    }
    const pgCode = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
    if (pgCode === '57014') {
      timedOutOrAborted = true;
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres statement timed out', { provider: 'postgres' });
    }
    if (pgCode === '25006') {
      throw new CommerceMcpError('INVALID_ARGUMENTS', 'postgres rejected write operation in READ ONLY transaction', {
        provider: 'postgres',
      });
    }
    throw new CommerceMcpError(
      'UPSTREAM_ERROR',
      `postgres read-only query failed${pgCode ? ` (SQLSTATE ${pgCode})` : ''}`,
      { provider: 'postgres' },
    );
  } finally {
    let destroyClient: boolean = ctx.signal.aborted || timedOutOrAborted;
    let abortedDuringRollback = false;
    if (!destroyClient && inTransaction) {
      let rollbackPromise: Promise<unknown>;
      try {
        rollbackPromise = client.query('ROLLBACK');
      } catch {
        destroyClient = true;
        rollbackPromise = Promise.resolve();
      }
      if (!destroyClient) {
        rollbackPromise.catch(() => {});
        const cleanupTimeoutMs = Math.min(ROLLBACK_CLEANUP_TIMEOUT_MS, stmtTimeoutMs);
        const outcome = await new Promise<'ok' | 'failed' | 'timeout' | 'aborted'>(resolve => {
          let settled = false;
          const finish = (status: 'ok' | 'failed' | 'timeout' | 'aborted'): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            ctx.signal.removeEventListener('abort', onAbort);
            resolve(status);
          };
          const onAbort = (): void => finish('aborted');
          const timer = setTimeout(() => finish('timeout'), cleanupTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
          if (ctx.signal.aborted) {
            finish('aborted');
            return;
          }
          ctx.signal.addEventListener('abort', onAbort, { once: true });
          rollbackPromise.then(
            () => finish('ok'),
            () => finish('failed'),
          );
        });
        if (outcome !== 'ok') {
          destroyClient = true;
          if (outcome === 'aborted') {
            abortedDuringRollback = true;
          }
        }
      }
    }
    if (ctx.signal.aborted) {
      destroyClient = true;
    }
    releaseOnce(destroyClient);
    if ((abortedDuringRollback || ctx.signal.aborted) && !tryThrew) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'postgres query aborted during rollback', {
        provider: 'postgres',
      });
    }
  }
}

export function createPostgresHandlers(
  cfg: PostgresProviderConfig,
  poolOverride?: pg.Pool,
): Record<string, ToolHandler> {
  const pool =
    poolOverride ??
    new Pool({
      connectionString: cfg.connectionString,
      max: 4,
      idleTimeoutMillis: 2_000,
      connectionTimeoutMillis: 5_000,
      allowExitOnIdle: true,
    });
  if (!poolOverride) {
    pool.on('error', () => {
      // Prevent unhandled pool error events on transient idle disconnects
    });
  }

  const configuredMaxRows = typeof cfg.maxRows === 'number' && Number.isSafeInteger(cfg.maxRows)
    ? Math.min(Math.max(cfg.maxRows, 1), MAX_SCHEMA_ROWS)
    : MAX_SCHEMA_ROWS;
  const allowedViewsSet = cfg.allowedViews && cfg.allowedViews.length > 0
    ? new Set(cfg.allowedViews.map(v => v.trim()))
    : undefined;

  return {
    async postgres_query_readonly(args, ctx) {
      const viewName = String(args.view_name).trim();
      const cursor = typeof args.cursor === 'string' && args.cursor.length > 0 ? args.cursor : null;
      if (cursor !== null) {
        assertOpaqueCursorInputLength('postgres', 'cursor', cursor);
      }
      const requestedLimit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? args.limit
        : 50;
      const effectiveLimit = Math.min(Math.max(requestedLimit, 1), configuredMaxRows);

      if (allowedViewsSet && !allowedViewsSet.has(viewName)) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          `postgres view_name "${viewName}" is not in POSTGRES_READONLY_ALLOWED_VIEWS`,
          { provider: 'postgres' },
        );
      }

      let sql: string;
      const configuredViewSql = cfg.views && Object.hasOwn(cfg.views, viewName) ? cfg.views[viewName] : undefined;
      if (configuredViewSql !== undefined) {
        const innerSql = assertReadOnlySelectSql(configuredViewSql);
        sql = `SELECT _archway_ro_view.*, (_archway_ro_view.id)::text AS __archway_cursor_id FROM (\n${innerSql}\n) AS _archway_ro_view WHERE ($1::text IS NULL OR (_archway_ro_view.id)::text > $1::text) ORDER BY (_archway_ro_view.id)::text ASC LIMIT $2`;
      } else {
        const quoted = quoteSafeViewIdentifier(viewName);
        sql = `SELECT _archway_ro_view.*, (_archway_ro_view.id)::text AS __archway_cursor_id FROM ${quoted} AS _archway_ro_view WHERE ($1::text IS NULL OR (_archway_ro_view.id)::text > $1::text) ORDER BY (_archway_ro_view.id)::text ASC LIMIT $2`;
      }

      const rawRows = await executeReadOnlySql(pool, sql, [cursor, effectiveLimit + 1], ctx);
      const hasMore = rawRows.length > effectiveLimit;
      const pageRows = hasMore ? rawRows.slice(0, effectiveLimit) : rawRows;

      const rows = pageRows.map(rawRow => {
        const { __archway_cursor_id: cursorIdRaw, ...row } = rawRow;
        const resolvedRawId = Object.hasOwn(rawRow, '__archway_cursor_id') ? cursorIdRaw : row.id;
        if (resolvedRawId === undefined || resolvedRawId === null) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `postgres view "${viewName}" returned a row missing a non-empty "id" column`,
            { provider: 'postgres' },
          );
        }
        const id = String(resolvedRawId);
        if (id.length === 0) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `postgres view "${viewName}" returned a row missing a non-empty "id" column`,
            { provider: 'postgres' },
          );
        }
        assertOpaqueCursorLength('postgres', 'id', id);
        const updatedAt = formatUpdatedAt(row.updated_at);
        return {
          id,
          ...(updatedAt ? { updated_at: updatedAt } : {}),
        };
      });

      const nextCursor = hasMore && rows.length > 0 ? rows[rows.length - 1]!.id : undefined;
      const output = {
        rows,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
      if (Buffer.byteLength(JSON.stringify(output), 'utf8') > ctx.maxResponseBytes) {
        throw new CommerceMcpError('RESPONSE_TOO_LARGE', 'postgres output exceeded byte limit', {
          provider: 'postgres',
        });
      }
      return output;
    },
  };
}
