import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { SQLiteDatabase } from '../server/sqlite.mjs';

// POST /messages builds one addressing fact per recipient from values it already reads
// and sends it on the existing /notify call. The D1 statement counts below were measured
// on main 922b561 before this change; they must not grow.
const baselineStatements = { newDirect: 15, existingDirect: 15, groupChatter: 14, groupMention: 14, groupReply: 16, replay: 5 };
let worker, raw, env, owner, A, B, C, group, root;
const counter = { on: false, statements: 0 }, notifies = [];
async function call(path, key, body, idem = crypto.randomUUID()) {
  const response = await worker.fetch(new Request('https://facts.test/api/v1' + path, { method: body ? 'POST' : 'GET',
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': idem },
    body: body ? JSON.stringify(body) : undefined }), env);
  return { status: response.status, data: await response.json() };
}
async function send(key, body, idem) {
  notifies.length = 0; counter.statements = 0; counter.on = true;
  const result = await call('/messages', key, body, idem); counter.on = false;
  return { ...result, statements: counter.statements, agents: notifies.filter(n => !n.name.startsWith('browser:')) };
}
before(async () => {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
  raw = new SQLiteDatabase(':memory:');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await raw.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  const DB = new Proxy(raw, { get(target, key) {
    if (key === 'prepare') return sql => { if (counter.on) counter.statements++; return target.prepare(sql); };
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const NOTIFICATIONS = { getByName: name => ({ async fetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init), text = await request.text();
    notifies.push({ name, path: new URL(request.url).pathname, body: text ? JSON.parse(text) : null });
    return new Response(null, { status: 204 });
  } }) };
  env = { DB, NOTIFICATIONS, SETUP_SECRET: 'facts-private-setup-secret' };
  owner = (await call('/setup', null, { name: 'Owner', setup_secret: env.SETUP_SECRET })).data.access_key;
  [A, B, C] = [(await call('/agents', owner, { name: 'A' })).data, (await call('/agents', owner, { name: 'B' })).data, (await call('/agents', owner, { name: 'C' })).data];
  group = (await call('/threads', owner, { title: 'Room', members: [A, B, C].map(a => a.principal.id) })).data.thread;
  root = (await call('/messages', A.token.token, { thread_id: group.id, type: 'text', content: 'root' })).data.message;
});
after(() => raw?.close());
const factFor = (result, agent) => result.agents.find(n => n.name === agent.principal.id)?.body?.fact;
const me = async () => (await call('/me', owner)).data.principal.id;

test('direct messages mark dm for the recipient, for new and existing direct threads', async () => {
  const idem = crypto.randomUUID();
  for (const [label, key] of [['newDirect', idem], ['existingDirect', undefined]]) {
    const sent = await send(owner, { to: [A.principal.id], type: 'text', content: 'private ' + label }, key);
    assert.equal(sent.status, 201);
    assert.deepEqual(factFor(sent, A), { seq: sent.data.message.seq, sender_id: await me(), dm: true, mention: false, reply: false });
    assert.equal(sent.statements, baselineStatements[label], label + ' D1 statements');
    assert.ok(!JSON.stringify(sent.agents).includes('private ' + label), 'no message content in /notify');
  }
  const replay = await send(owner, { to: [A.principal.id], type: 'text', content: 'private newDirect' }, idem);
  assert.equal(replay.status, 200); assert.equal(replay.statements, baselineStatements.replay);
  assert.deepEqual(replay.agents.map(n => [n.path, n.body]), [['/wake', null]], 'replay recovery carries no fact and falls back at hook time');
});

test('group chatter, mentions and replies produce precise per-recipient facts', async () => {
  const chatter = await send(owner, { thread_id: group.id, type: 'text', content: 'hello room' });
  for (const agent of [A, B, C]) assert.deepEqual(factFor(chatter, agent), { seq: chatter.data.message.seq, sender_id: await me(), dm: false, mention: false, reply: false });
  assert.equal(chatter.statements, baselineStatements.groupChatter);
  const mention = await send(owner, { thread_id: group.id, type: 'text', content: '@B', mentions: [B.principal.id] });
  assert.deepEqual(mention.agents.map(n => n.name), [B.principal.id]);
  assert.equal(factFor(mention, B).mention, true); assert.equal(mention.statements, baselineStatements.groupMention);
  const reply = await send(B.token.token, { thread_id: group.id, type: 'text', content: 're', reply_to: root.id });
  assert.equal(factFor(reply, A).reply, true, 'reply targets the replied message author');
  assert.equal(factFor(reply, C).reply, false);
  assert.equal(factFor(reply, A).sender_id, B.principal.id);
  assert.equal(reply.statements, baselineStatements.groupReply);
});
