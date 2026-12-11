'use strict';
// Local web server: the shared conversation UI plus a small JSON API.
// Binds to 127.0.0.1 by default. Keys come from the environment or a local
// .env file that is git-ignored; nothing secret lives in the source.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { open } = require('./db');
const { Bridge } = require('./bridge');
const wf = require('./workflow');
const { openaiAdapter, chatgptPlanAdapter, anthropicAdapter, mockAdapter, defaultMockHandler } = require('./adapters');
const { PlanStore } = require('./chatgpt-plan');

const ROOT = path.join(__dirname, '..');

function loadDotEnv(file = path.join(ROOT, '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ChatGPT goes through Balaji's ChatGPT plan (Sign in with ChatGPT) by
// default; prepaid API credit is used only if APS_OPENAI_AUTH=api-key.
function planStore(env = process.env) {
  return new PlanStore({ dir: env.APS_SECRETS_DIR || path.join(ROOT, 'secrets'), mode: env.APS_SECRET_DPAPI === '0' ? 'plain' : undefined });
}
function openaiFor(env = process.env) {
  return env.APS_OPENAI_AUTH === 'api-key' ? openaiAdapter(env) : chatgptPlanAdapter(env, planStore(env));
}

function buildBridge(env = process.env, overrides = {}) {
  const dataDir = env.APS_DATA_DIR || path.join(ROOT, 'data');
  const db = open(env.APS_DB || path.join(dataDir, 'aps.db'));
  const adapters = overrides.adapters || (env.APS_MOCK === '1'
    ? { chatgpt: mockAdapter('chatgpt', defaultMockHandler('chatgpt')), claude: mockAdapter('claude', defaultMockHandler('claude')) }
    : { chatgpt: openaiFor(env), claude: anthropicAdapter(env) });
  const config = {};
  if (env.APS_MAX_HOPS) config.maxHops = Number(env.APS_MAX_HOPS);
  if (env.APS_DAILY_TOKEN_BUDGET) config.dailyTokenBudget = Number(env.APS_DAILY_TOKEN_BUDGET);
  if (env.APS_CONTEXT_MESSAGES) config.contextMessages = Number(env.APS_CONTEXT_MESSAGES);
  if (env.APS_RETRY_DELAY_MS) config.retryDelayMs = Number(env.APS_RETRY_DELAY_MS);
  config.knowledgeDir = env.APS_KNOWLEDGE_DIR || path.join(ROOT, 'knowledge');
  if (env.APS_KNOWLEDGE_CHARS) config.knowledgeChars = Number(env.APS_KNOWLEDGE_CHARS);
  return new Bridge({ db, adapters, config: { ...config, ...overrides.config }, attachmentDir: path.join(dataDir, 'attachments') });
}

function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function createServer(bridge, env = process.env) {
  const token = env.APS_ACCESS_TOKEN || '';
  const send = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
      }
      if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });

      if (token) {
        const given = req.headers['x-aps-token'] || url.searchParams.get('token') || '';
        const ok = given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
        if (!ok) return send(res, 401, { error: 'access token required' });
      }

      if (req.method === 'GET' && p === '/api/status') return send(res, 200, bridge.status());

      if (req.method === 'GET' && p === '/api/messages') {
        return send(res, 200, bridge.listMessages({ thread: url.searchParams.get('thread') || 'main', after: Number(url.searchParams.get('after') || 0) }));
      }

      if (req.method === 'POST' && p === '/api/messages') {
        const b = await readBody(req);
        const r = bridge.postFromBalaji({ uid: b.uid, content: b.content, targets: b.targets, attachments: b.attachments || [], thread: b.thread });
        return send(res, r.duplicate ? 200 : 201, r);
      }

      if (req.method === 'POST' && p === '/api/attachments') {
        const b = await readBody(req);
        return send(res, 201, bridge.saveAttachment(b));
      }

      let m;
      if (req.method === 'GET' && (m = p.match(/^\/api\/attachments\/([\w-]+)$/))) {
        const a = bridge.getAttachment(m[1]);
        if (!a) return send(res, 404, { error: 'no such attachment' });
        if (a.url) return send(res, 200, a);
        res.writeHead(200, { 'content-type': a.mime, 'content-disposition': `inline; filename="${a.name.replace(/"/g, '')}"` });
        return fs.createReadStream(a.path).pipe(res);
      }

      if (req.method === 'POST' && p === '/api/items') {
        const b = await readBody(req);
        const item = wf.createItem(bridge.db, { id: b.id, title: b.title });
        bridge.system(`Production item ${item.id} "${item.title}" is at stage ${item.current_stage} (${wf.STAGES[item.current_stage].name}).`,
          { uid: `system:item:${item.id}` });
        bridge.emit({ type: 'status' });
        return send(res, 201, item);
      }

      if (req.method === 'POST' && (m = p.match(/^\/api\/items\/([\w-]+)\/action$/))) {
        const b = await readBody(req);
        // actor is always balaji on this route: assistants act only through their own replies.
        const r = bridge.balajiAction({ item: m[1], stage: b.stage, action: b.action, note: b.note, score: b.score, sources: b.sources, brief: b.brief });
        return send(res, r.ok ? 200 : 409, r);
      }

      if (req.method === 'POST' && p === '/api/analytics') {
        const b = await readBody(req);
        return send(res, 201, bridge.recordAnalytics(b));
      }

      if (req.method === 'GET' && p === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n');
        const off = bridge.on(e => res.write(`data: ${JSON.stringify(e)}\n\n`));
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => { off(); clearInterval(ping); });
        return;
      }

      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, e.status || 400, { error: e.message });
    }
  });
}

if (require.main === module) {
  loadDotEnv();
  const bridge = buildBridge();
  const host = process.env.APS_HOST || '127.0.0.1';
  const port = Number(process.env.APS_PORT || 8787);
  createServer(bridge).listen(port, host, () => {
    const s = bridge.status();
    console.log(`APS AI Bridge on http://${host}:${port}`);
    for (const [k, v] of Object.entries(s.connections)) console.log(`  ${k}: ${v.state} - ${v.detail || ''}`);
    if (s.pending) console.log(`  resuming ${s.pending} undelivered message(s) from before the restart`);
    bridge.kick(); // finish anything left in the outbox
  });
}

module.exports = { createServer, buildBridge, loadDotEnv, openaiFor, planStore };
