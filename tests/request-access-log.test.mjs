import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';

async function loadRequestLog() {
  const bundled = await build({ entryPoints: ['src/request-log.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
}

function parseReqLogs(lines) {
  return lines.map(line => {
    if (typeof line !== 'string') return null;
    try {
      const value = JSON.parse(line);
      return value && value.type === 'req' ? value : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
}

test('D1 wrapper counts queries and rows_read for first, all, run, and batch', async () => {
  const { createRequestLog, instrumentEnv } = await loadRequestLog();
  const log = createRequestLog();
  const env = instrumentEnv({
    DB: fakeD1(),
    ASSETS: { fetch: async () => new Response('ok') },
    SETUP_SECRET: 'x'.repeat(24)
  }, log);

  assert.equal(await env.DB.prepare('select one').bind(1).first('n'), 7);
  const all = await env.DB.prepare('select all').all();
  assert.equal(all.results.length, 2);
  await env.DB.prepare('update').run();
  await env.DB.batch([
    env.DB.prepare('batch-a'),
    env.DB.prepare('batch-b')
  ]);
  await env.DB.prepare('missing-meta').all();
  await env.DB.exec('pragma');

  assert.equal(log.queries, 7);
  assert.equal(log.rows_read, 1 + 4 + 2 + 3 + 5 + 0 + 0);
});

test('each Worker request emits one access log line with principal and D1 counts', async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))).default;
  const { SQLiteDatabase } = await import('../server/sqlite.mjs');
  const db = new SQLiteDatabase(':memory:');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const setup = 'local-test-setup-secret-with-32-bytes';
  const origin = 'https://agentpeerchat.test';
  const env = { DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('static assets') } };
  const captured = [];
  const originalLog = console.log;
  console.log = (...args) => {
    captured.push(args[0]);
    originalLog.apply(console, args);
  };

  async function call(path, { method = 'GET', key, body, query = '' } = {}) {
    const before = captured.length;
    const response = await worker.fetch(new Request(`${origin}/api/v1${path}${query}`, {
      method,
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    }), env);
    const data = await response.json();
    const lines = parseReqLogs(captured.slice(before));
    assert.equal(lines.length, 1, `expected one req log for ${method} ${path}, got ${JSON.stringify(lines)}`);
    return { status: response.status, data, headers: response.headers, log: lines[0] };
  }

  try {
    const status = await call('/status');
    assert.equal(status.status, 200);
    assert.equal(status.log.principal, null);
    assert.equal(status.log.kind, null);
    assert.equal(status.log.method, 'GET');
    assert.equal(status.log.path, '/api/v1/status');
    assert.equal(status.log.status, 200);
    assert.equal(status.log.queries, 1);
    assert.equal(typeof status.log.rows_read, 'number');
    assert.ok(status.log.ms >= 0);
    assert.equal(JSON.stringify(status.log).includes(setup), false);

    const denied = await call('/setup', { method: 'POST', body: { name: 'Operator', setup_secret: 'wrong' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.log.status, 403);
    assert.equal(denied.log.principal, null);
    assert.equal(denied.log.path, '/api/v1/setup');

    const setupResult = await call('/setup', { method: 'POST', body: { name: 'Operator', setup_secret: setup } });
    assert.equal(setupResult.status, 201);
    const ownerKey = setupResult.data.access_key;
    const ownerId = setupResult.data.principal.id;
    assert.equal(setupResult.log.principal, null, 'setup authenticates with the setup secret, not a principal');
    assert.ok(setupResult.log.queries >= 1);
    assert.equal(JSON.stringify(setupResult.log).includes(ownerKey), false);

    const unauthorized = await call('/me', { key: 'invalid' });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.log.principal, null);
    assert.equal(unauthorized.log.status, 401);
    assert.ok(unauthorized.log.queries >= 1);

    const me = await call('/me', { key: ownerKey });
    assert.equal(me.status, 200);
    assert.equal(me.log.principal, ownerId);
    assert.equal(me.log.kind, 'owner');
    assert.equal(me.log.path, '/api/v1/me');
    assert.ok(me.log.queries >= 1);
    assert.equal(JSON.stringify(me.log).includes(ownerKey), false);
    assert.equal(me.log.path.includes('?'), false);

    const agent = await call('/agents', { method: 'POST', key: ownerKey, body: { name: 'Logger' } });
    assert.equal(agent.status, 201);
    assert.equal(agent.log.principal, ownerId);
    assert.equal(agent.log.kind, 'owner');
    assert.equal(agent.log.status, 201);
    assert.ok(agent.log.queries >= 2, 'agent create uses a count plus a batch');
    assert.equal(JSON.stringify(agent.log).includes(agent.data.token.token), false);

    const paged = await call('/threads', { key: ownerKey, query: '?after=0&limit=10&token=should-not-appear' });
    assert.equal(paged.status, 200);
    assert.equal(paged.log.path, '/api/v1/threads');
    assert.equal(JSON.stringify(paged.log).includes('should-not-appear'), false);
    assert.equal(JSON.stringify(paged.log).includes('after=0'), false);

    const asset = (() => {
      const before = captured.length;
      return worker.fetch(new Request(`${origin}/sw.js`), env).then(async response => {
        const lines = parseReqLogs(captured.slice(before));
        assert.equal(lines.length, 1);
        return { status: response.status, log: lines[0] };
      });
    })();
    const assetResult = await asset;
    assert.equal(assetResult.log.path, '/sw.js');
    assert.equal(assetResult.log.principal, null);
    assert.equal(assetResult.log.queries, 0);
  } finally {
    console.log = originalLog;
    db.close();
  }
});

function fakeD1() {
  const stmt = (sql) => {
    const prepared = {
      bind() { return prepared; },
      async first() { throw new Error('first should go through the wrapper all() path'); },
      async all() {
        if (sql === 'select one') return { results: [{ n: 7 }], meta: { rows_read: 1 } };
        if (sql === 'select all') return { results: [{ n: 1 }, { n: 2 }], meta: { rows_read: 4 } };
        if (sql === 'missing-meta') return { results: [{ n: 1 }], success: true };
        return { results: [], meta: { rows_read: 0 } };
      },
      async run() { return { success: true, results: [], meta: { rows_read: 2 } }; },
      execute() {
        if (sql === 'batch-a') return { success: true, results: [], meta: { rows_read: 3 } };
        if (sql === 'batch-b') return { success: true, results: [], meta: { rows_read: 5 } };
        return { success: true, results: [], meta: { rows_read: 0 } };
      }
    };
    return prepared;
  };
  return {
    prepare(sql) { return stmt(sql); },
    async batch(statements) { return statements.map(statement => statement.execute()); },
    async exec() { return { count: 0, duration: 0 }; }
  };
}
