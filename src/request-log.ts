import type { Env } from './types';

export interface RequestLog {
  principal: string | null;
  kind: string | null;
  queries: number;
  rows_read: number;
  t0: number;
}

const logs = new WeakMap<object, RequestLog>();
const statements = new WeakMap<object, D1PreparedStatement>();

export function createRequestLog(): RequestLog {
  return { principal: null, kind: null, queries: 0, rows_read: 0, t0: Date.now() };
}

function rowsRead(result: unknown): number {
  if (typeof result !== 'object' || result === null) return 0;
  const meta = (result as { meta?: { rows_read?: unknown } }).meta;
  return typeof meta?.rows_read === 'number' && Number.isFinite(meta.rows_read) ? meta.rows_read : 0;
}

function record(log: RequestLog, result: unknown, queryCount = 1): void {
  log.queries += queryCount;
  if (Array.isArray(result)) {
    for (const item of result) log.rows_read += rowsRead(item);
    return;
  }
  log.rows_read += rowsRead(result);
}

function instrumentStatement(stmt: D1PreparedStatement, log: RequestLog): D1PreparedStatement {
  const wrapped = {
    bind(...values: unknown[]) {
      return instrumentStatement(stmt.bind(...values), log);
    },
    async first(colName?: string) {
      // Official D1 first() already fetches the full result set and discards meta.
      // Going through all() lets us keep that behavior and count rows_read.
      const result = await stmt.all<Record<string, unknown>>();
      record(log, result);
      const row = result.results[0];
      if (!row) return null;
      if (colName !== undefined) {
        if (row[colName] === undefined) {
          throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${colName})`, { cause: new Error('Column not found') });
        }
        return row[colName];
      }
      return row;
    },
    async run() {
      const result = await stmt.run();
      record(log, result);
      return result;
    },
    async all() {
      const result = await stmt.all();
      record(log, result);
      return result;
    },
    async raw(options?: { columnNames?: boolean }) {
      const result = await stmt.raw(options as never);
      record(log, result);
      return result;
    },
  };
  statements.set(wrapped, stmt);
  return wrapped as unknown as D1PreparedStatement;
}

function instrumentD1<T extends D1Database | D1DatabaseSession>(db: T, log: RequestLog): T {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (query: string) => instrumentStatement(target.prepare(query), log);
      }
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const raw = stmts.map(s => statements.get(s) ?? s);
          const results = await target.batch(raw);
          record(log, results, Array.isArray(results) ? results.length : 1);
          return results;
        };
      }
      if (prop === 'exec' && typeof (target as D1Database).exec === 'function') {
        return async (query: string) => {
          const result = await (target as D1Database).exec(query);
          record(log, result);
          return result;
        };
      }
      if (prop === 'withSession' && typeof (target as D1Database).withSession === 'function') {
        return (constraint?: D1SessionConstraint | D1SessionBookmark) =>
          instrumentD1((target as D1Database).withSession(constraint), log);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value === undefined ? Reflect.get(target, prop, receiver) : value;
    }
  });
}

export function instrumentEnv(env: Env, log: RequestLog): Env {
  const wrapped = { ...env, DB: instrumentD1(env.DB, log) };
  logs.set(wrapped, log);
  return wrapped;
}

export function setRequestActor(env: Env, principal: { id: string; kind: string }): void {
  const log = logs.get(env);
  if (!log) return;
  log.principal = principal.id;
  log.kind = principal.kind;
}

export function emitRequestLog(log: RequestLog, request: Request, status: number): void {
  console.log(JSON.stringify({
    type: 'req',
    principal: log.principal,
    kind: log.kind,
    method: request.method,
    path: new URL(request.url).pathname,
    status,
    queries: log.queries,
    rows_read: log.rows_read,
    ms: Date.now() - log.t0,
  }));
}
