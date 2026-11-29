import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { SQLiteDatabase } from '../server/sqlite.mjs';
import { createApplication } from '../server/app.mjs';

// thread_members.sent_count is maintained by triggers (migration 0020x). These checks run
// against both supported backends: Cloudflare D1 (Miniflare) and the self-hosted SQLite store.
const MIGRATION = '0020x_thread_member_sent_count.sql';
const files = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
const backends = {
  d1: async t => {
    const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'sent-count', modules: true, script: 'export default { fetch: () => new Response(null) }', compatibilityDate: '2026-10-02', d1Databases: { DB: 'sent-count' } }] }));
    t.after(() => mf.dispose());
    return mf.getD1Database('DB');
  },
  sqlite: async t => { const db = new SQLiteDatabase(':memory:'); t.after(() => db.close()); return db; }
};
const apply = async (db, names) => { for (const file of names) await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' ')); };
const counts = async (db, thread) => Object.fromEntries((await db.prepare('SELECT principal_id, sent_count FROM thread_members WHERE thread_id = ? ORDER BY principal_id').bind(thread).all()).results.map(r => [r.principal_id, r.sent_count]));
const drift = async db => (await db.prepare(`SELECT tm.thread_id, tm.principal_id, tm.sent_count,
  (SELECT COUNT(*) FROM messages m WHERE m.thread_id = tm.thread_id AND m.sender_id = tm.principal_id) AS actual
  FROM thread_members tm WHERE tm.sent_count IS NOT (SELECT COUNT(*) FROM messages m WHERE m.thread_id = tm.thread_id AND m.sender_id = tm.principal_id)`).all()).results;
let n = 0;
const post = (db, thread, sender) => { n++; return db.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES (?,?,?,'text','\"hi\"',?,?)").bind(`m${n}`, thread, sender, `k${n}`, `h${n}`).run(); };
const seed = "INSERT INTO principals(id,name,kind) VALUES ('owner','Owner','owner'),('a','A','agent'),('b','B','agent'),('c','C','agent'); INSERT INTO threads(id,title,created_by) VALUES ('t1','One','a'),('t2','Two','a');";

for (const [name, open] of Object.entries(backends)) {
  test(`${name}: sent_count follows inserts, late joins, re-joins, deletes and moves`, async t => {
    const db = await open(t); n = 0;
    await apply(db, files);
    await db.exec(seed);
    await db.exec("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t1','a'),('t1','b'),('t2','a')");
    assert.deepEqual(await counts(db, 't1'), { a: 0, b: 0 });

    await post(db, 't1', 'a'); await post(db, 't1', 'a'); await post(db, 't1', 'b'); await post(db, 't2', 'a');
    assert.deepEqual(await counts(db, 't1'), { a: 2, b: 1 }, 'per member, per thread');
    assert.deepEqual(await counts(db, 't2'), { a: 1 });

    // An observer (owner) posts without a membership row; the row added later starts from the real count.
    await post(db, 't1', 'owner'); await post(db, 't1', 'owner');
    await db.exec("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t1','owner')");
    assert.equal((await counts(db, 't1')).owner, 2, 'late membership is backfilled on insert');

    // A duplicate INSERT OR IGNORE (every message post issues one) must not reset the count.
    await db.prepare("INSERT OR IGNORE INTO thread_members(thread_id,principal_id) VALUES ('t1','a')").run();
    assert.equal((await counts(db, 't1')).a, 2);

    // The API batch order: membership first, then the message.
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO thread_members(thread_id,principal_id) VALUES ('t1','c')"),
      db.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('batch','t1','c','text','\"x\"','kb','hb')")
    ]);
    assert.equal((await counts(db, 't1')).c, 1, 'joining and posting in one batch counts once');

    // Leaving and re-joining recomputes from history.
    await db.exec("DELETE FROM thread_members WHERE thread_id = 't1' AND principal_id = 'b'");
    await post(db, 't1', 'b');
    await db.exec("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t1','b')");
    assert.equal((await counts(db, 't1')).b, 2);

    // Deletes and moves between threads or senders.
    await db.exec("DELETE FROM messages WHERE id = 'm1'");
    assert.equal((await counts(db, 't1')).a, 1);
    await db.exec("UPDATE messages SET thread_id = 't2' WHERE id = 'm2'");
    assert.deepEqual([(await counts(db, 't1')).a, (await counts(db, 't2')).a], [0, 2]);
    await db.exec("UPDATE messages SET sender_id = 'c' WHERE id = 'm3'");
    assert.deepEqual([(await counts(db, 't1')).b, (await counts(db, 't1')).c], [1, 2]);
    await db.exec("UPDATE messages SET content = '\"edited\"' WHERE thread_id = 't1'");
    await db.exec("DELETE FROM messages WHERE thread_id = 't1' AND sender_id = 'owner'");
    assert.equal((await counts(db, 't1')).owner, 0);

    assert.deepEqual(await drift(db), [], 'counter equals COUNT(*) for every membership');
  });

  test(`${name}: migration backfills existing history, including senders who joined later`, async t => {
    const db = await open(t); n = 0;
    await apply(db, files.filter(f => f < MIGRATION));
    await db.exec(seed);
    await db.exec("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t1','a'),('t1','b'),('t2','b')");
    for (const [thread, sender, times] of [['t1', 'a', 3], ['t1', 'b', 1], ['t2', 'b', 2], ['t1', 'owner', 1]]) for (let i = 0; i < times; i++) await post(db, thread, sender);
    await apply(db, [MIGRATION]);
    assert.deepEqual(await counts(db, 't1'), { a: 3, b: 1 });
    assert.deepEqual(await counts(db, 't2'), { b: 2 });
    await db.exec("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t1','owner')");
    assert.equal((await counts(db, 't1')).owner, 1);
    await post(db, 't1', 'a');
    assert.equal((await counts(db, 't1')).a, 4);
    assert.deepEqual(await drift(db), []);
    await apply(db, files.filter(f => f > MIGRATION));
    assert.deepEqual(await drift(db), [], 'later migrations keep the counter intact');
  });
}

test('GET /threads reads the stored counter instead of counting messages', async () => {
  const source = await readFile('src/index.ts', 'utf8');
  const query = source.slice(source.indexOf("path === '/threads' && method === 'GET'"));
  const participants = query.slice(0, query.indexOf('AS participants'));
  assert.match(participants, /'sent_count', tm\.sent_count/);
  assert.doesNotMatch(participants, /FROM messages/);
});

test('API: participants report sent_count for members, observers, late joiners and replays', { timeout: 30000 }, async t => {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
  const root = await mkdtemp(join(tmpdir(), 'agentpeerchat-sent-count-'));
  const secret = 'fixture-setup-secret-with-at-least-24-characters';
  const app = await createApplication({ worker, databasePath: join(root, 'store.sqlite'), setupSecret: secret, publicUrl: 'http://localhost:8787', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations') });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const url = 'http://127.0.0.1:' + app.server.address().port;
  async function api(path, token, body, idempotency) {
    const r = await fetch(url + '/api/v1' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(r.ok, `${path} ${r.status}`); return r.json();
  }
  const r = await fetch(url + '/api/v1/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Owner', setup_secret: secret }) });
  const owner = await r.json(), ownerKey = owner.access_key;
  const agents = [];
  for (const name of ['Alpha', 'Beta', 'Gamma']) agents.push(await api('/agents', ownerKey, { name }));
  const [alpha, beta, gamma] = agents.map(x => ({ id: x.principal.id, key: x.token.token }));
  const thread = (await api('/threads', alpha.key, { title: 'Counting', members: [beta.id] })).thread.id;
  const say = (who, key) => api('/messages', who.key, { thread_id: thread, type: 'text', content: key }, key);
  await say(alpha, 'a1'); await say(alpha, 'a2'); await say(beta, 'b1');
  await say(alpha, 'a2'); // idempotent replay: no new message, no new count
  await api('/messages', ownerKey, { thread_id: thread, type: 'text', content: 'owner joins by posting' }, 'o1');
  await api(`/threads/${thread}/members`, alpha.key, { members: [gamma.id] });
  const sent = async key => Object.fromEntries((await api('/threads', key)).items.find(x => x.id === thread).participants.map(p => [p.id, p.sent_count]));
  const ownerId = (await api('/me', ownerKey)).principal.id;
  let view = await sent(gamma.key);
  assert.equal(view[alpha.id], 2); assert.equal(view[beta.id], 1); assert.equal(view[gamma.id], 0);
  assert.equal(Object.values(view).reduce((x, y) => x + y, 0), 4, 'owner observer counted once');
  assert.equal(view[ownerId], 1, 'owner observer gains a membership with its one message');
  await say(gamma, 'g1');
  view = await sent(ownerKey);
  assert.equal(view[gamma.id], 1);
  const listed = (await api('/threads', ownerKey)).items.find(x => x.id === thread);
  assert.equal(Object.values(view).reduce((x, y) => x + y, 0), listed.message_count, 'sum of sent_count equals message_count');
});
