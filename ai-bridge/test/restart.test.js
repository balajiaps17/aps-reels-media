'use strict';
// Persistence across restarts, through the real HTTP server in a child process.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { open } = require('../src/db');
const { Bridge } = require('../src/bridge');
const { mockAdapter } = require('../src/adapters');
const { tmpDir } = require('./helpers');

const SERVER = path.join(__dirname, '..', 'src', 'server.js');

function startServer(dataDir, port) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    env: { ...process.env, APS_MOCK: '1', APS_DATA_DIR: dataDir, APS_PORT: String(port), APS_HOST: '127.0.0.1', APS_RETRY_DELAY_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => { out += d; if (out.includes('APS AI Bridge on')) resolve({ child, out: () => out }); });
    child.stderr.on('data', d => { out += d; });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${out}`)));
  });
}
const children = new Set();
test.after(() => { for (const c of children) c.kill('SIGKILL'); });
const stop = (child) => new Promise(r => { child.removeAllListeners('exit'); child.on('exit', r); child.kill('SIGTERM'); });
const base = (port) => `http://127.0.0.1:${port}`;
async function j(port, p, opts) {
  const r = await fetch(base(port) + p, { ...opts, headers: { 'content-type': 'application/json' } });
  return { status: r.status, body: await r.json() };
}
async function waitIdle(port) {
  for (let i = 0; i < 100; i++) {
    const { body } = await j(port, '/api/status');
    if (!body.busy && !body.pending) return body;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('server never went idle');
}

test('history, attachments and approvals survive a restart', async () => {
  const dir = tmpDir();
  const port = 18000 + Math.floor(Math.random() * 1000);

  let { child } = await startServer(dir, port);
  const att = (await j(port, '/api/attachments', { method: 'POST', body: JSON.stringify({ name: 'brief.txt', mime: 'text/plain', text: 'persisted attachment' }) })).body;
  await j(port, '/api/items', { method: 'POST', body: JSON.stringify({ id: 'P1', title: 'persist test' }) });
  const post = await j(port, '/api/messages', { method: 'POST', body: JSON.stringify({ uid: 'balaji:persist', content: 'before restart', attachments: [att.id] }) });
  assert.equal(post.status, 201);
  await waitIdle(port);
  const before = (await j(port, '/api/messages')).body;
  assert.ok(before.some(m => m.sender === 'chatgpt' && m.meta.simulated));
  assert.ok(before.some(m => m.sender === 'claude' && m.meta.simulated));
  await stop(child);

  ({ child } = await startServer(dir, port));
  const after = (await j(port, '/api/messages')).body;
  assert.deepEqual(after.map(m => [m.id, m.uid, m.sender, m.content]), before.map(m => [m.id, m.uid, m.sender, m.content]));
  const file = await fetch(`${base(port)}/api/attachments/${att.id}`);
  assert.equal(await file.text(), 'persisted attachment');
  // Re-sending the same uid after restart is still a duplicate
  const again = await j(port, '/api/messages', { method: 'POST', body: JSON.stringify({ uid: 'balaji:persist', content: 'before restart' }) });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  const status = (await j(port, '/api/status')).body;
  assert.equal(status.items[0].id, 'P1');
  await stop(child);
});

test('a message caught mid-delivery by a crash is delivered after restart, once', async () => {
  const dir = tmpDir();
  // Simulate the crash: a bridge whose assistants never answer, then abandon it.
  const db = open(path.join(dir, 'aps.db'));
  const hang = (p) => mockAdapter(p, () => new Promise(() => {}));
  const b = new Bridge({ db, adapters: { chatgpt: hang('chatgpt'), claude: hang('claude') }, attachmentDir: path.join(dir, 'attachments') });
  b.postFromBalaji({ uid: 'balaji:crash', content: 'sent just before the crash' });
  await new Promise(r => setTimeout(r, 50));
  db.close();

  const port = 19000 + Math.floor(Math.random() * 1000);
  const { child, out } = await startServer(dir, port);
  for (let i = 0; i < 40 && !/resuming/.test(out()); i++) await new Promise(r => setTimeout(r, 25));
  assert.match(out(), /resuming 2 undelivered/);
  await waitIdle(port);
  const msgs = (await j(port, '/api/messages')).body;
  assert.equal(msgs.filter(m => m.sender === 'chatgpt').length, 1);
  assert.equal(msgs.filter(m => m.sender === 'claude').length, 1);
  await stop(child);
});

test('access token is enforced when set', async () => {
  const dir = tmpDir();
  const port = 17000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    env: { ...process.env, APS_MOCK: '1', APS_DATA_DIR: dir, APS_PORT: String(port), APS_ACCESS_TOKEN: 'test-token-123' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  await new Promise(r => child.stdout.on('data', d => String(d).includes('APS AI Bridge on') && r()));
  assert.equal((await fetch(`${base(port)}/api/status`)).status, 401);
  assert.equal((await fetch(`${base(port)}/api/status`, { headers: { 'x-aps-token': 'test-token-123' } })).status, 200);
  await stop(child);
});
