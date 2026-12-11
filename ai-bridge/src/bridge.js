'use strict';
// The bridge: one shared conversation, two assistants.
//
// Flow: Balaji's message is stored, then an outbox row ("delivery") is made
// for each assistant it goes to. A single worker drains the outbox in message
// order, calls the assistant with a compact context, stores the reply, applies
// any stage actions in it (as that assistant, never as anyone else), and, if
// the reply addresses the other assistant, queues it for them, up to a hop
// limit. Everything is in SQLite, so a restart picks up where it stopped.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { now } = require('./db');
const wf = require('./workflow');
const { systemFor } = require('./prompts');

const NAMES = { chatgpt: 'ChatGPT', claude: 'Claude', balaji: 'Balaji', system: 'SYSTEM' };
const OTHER = { chatgpt: 'claude', claude: 'chatgpt' };
const TEXT_MIME = /^(text\/|application\/(json|xml|csv|x-ndjson|markdown))/;

const DEFAULTS = {
  maxHops: 3,              // AI replies allowed in one chain started by Balaji
  contextMessages: 12,     // recent messages sent to an assistant
  maxCharsPerMessage: 2500,
  attachmentInlineChars: 6000,
  dailyTokenBudget: 300000,// input+output tokens, both providers, per UTC day
  maxAttempts: 3,
  retryDelayMs: 2000,
  dedupeWindow: 20,
  knowledgeDir: null,      // folder of .md/.txt files sent with every request (project instructions, rules, history)
  knowledgeChars: 12000,   // cap on knowledge text per request, to control cost
};

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function parseBlocks(text, tag) {
  const out = [];
  const errors = [];
  const re = new RegExp('```' + tag + '\\s*\\n([\\s\\S]*?)```', 'g');
  let m;
  while ((m = re.exec(text))) {
    try {
      const v = JSON.parse(m[1]);
      out.push(...(Array.isArray(v) ? v : [v]));
    } catch (e) {
      errors.push(`could not parse ${tag} block: ${e.message}`);
    }
  }
  return { items: out, errors };
}

// "@Claude" / "@ChatGPT" outside code blocks.
function mentions(text) {
  const plain = String(text).replace(/```[\s\S]*?```/g, '');
  const found = new Set();
  for (const m of plain.matchAll(/@(claude|chatgpt)\b/gi)) found.add(m[1].toLowerCase());
  return found;
}

class Bridge {
  constructor({ db, adapters, config = {}, attachmentDir }) {
    this.db = db;
    this.adapters = adapters;
    this.cfg = { ...DEFAULTS, ...config };
    this.attachmentDir = attachmentDir;
    this.running = null;
    this.listeners = new Set();
    for (const p of ['chatgpt', 'claude']) {
      const a = adapters[p];
      this.setConnection(p, a.configured ? 'ready' : 'not_configured',
        a.configured ? `${a.label} - ${a.model}` : `missing ${a.missing.join(', ')}`);
    }
  }

  // ---------- storage helpers ----------
  insertMessage(m) {
    const row = {
      uid: m.uid || `${m.sender}:${crypto.randomUUID()}`,
      thread: m.thread || 'main',
      ts: now(),
      sender: m.sender,
      content: String(m.content),
      attachments: JSON.stringify(m.attachments || []),
      parent_uid: m.parent_uid || null,
      hop: m.hop || 0,
      kind: m.kind || 'chat',
      content_sha: sha(norm(m.content)),
      meta: JSON.stringify(m.meta || {}),
    };
    const r = this.db.prepare(`INSERT OR IGNORE INTO messages (uid, thread, ts, sender, content, attachments, parent_uid, hop, kind, content_sha, meta)
      VALUES (:uid, :thread, :ts, :sender, :content, :attachments, :parent_uid, :hop, :kind, :content_sha, :meta)`).run(row);
    const msg = this.getMessage(row.uid);
    if (r.changes) this.emit({ type: 'message', message: msg });
    return { message: msg, inserted: r.changes > 0 };
  }

  getMessage(uid) {
    const m = this.db.prepare('SELECT * FROM messages WHERE uid = ?').get(uid);
    return m && this.decode(m);
  }

  decode(m) {
    const attachments = JSON.parse(m.attachments);
    const attachment_info = attachments.map(id => {
      const a = this.getAttachment(id);
      return a ? { id, name: a.name, mime: a.mime, size: a.size, url: a.url || null } : { id, name: `${id} (missing)` };
    });
    return { ...m, attachments, attachment_info, meta: JSON.parse(m.meta) };
  }

  listMessages({ thread = 'main', after = 0, limit = 500 } = {}) {
    return this.db.prepare('SELECT * FROM messages WHERE thread = ? AND id > ? ORDER BY id LIMIT ?')
      .all(thread, after, limit).map(m => this.decode(m));
  }

  system(content, { uid, parent_uid, thread, meta } = {}) {
    return this.insertMessage({ uid, sender: 'system', kind: 'system', content, parent_uid, thread, meta }).message;
  }

  addDelivery(messageUid, target) {
    this.db.prepare('INSERT OR IGNORE INTO deliveries (message_uid, target, updated) VALUES (?,?,?)').run(messageUid, target, now());
  }

  setDelivery(messageUid, target, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE deliveries SET ${keys.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE message_uid = ? AND target = ?`)
      .run(...keys.map(k => fields[k]), now(), messageUid, target);
  }

  setConnection(provider, state, detail) {
    this.db.prepare(`INSERT INTO connection_status (provider, state, detail, updated) VALUES (?,?,?,?)
      ON CONFLICT(provider) DO UPDATE SET state=excluded.state, detail=excluded.detail, updated=excluded.updated`)
      .run(provider, state, detail || null, now());
    this.emit({ type: 'status' });
  }

  tokensToday() {
    const day = new Date().toISOString().slice(0, 10);
    const r = this.db.prepare("SELECT COALESCE(SUM(input_tokens + output_tokens),0) t FROM usage WHERE ts >= ?").get(day);
    return Number(r.t);
  }

  // ---------- attachments ----------
  saveAttachment({ name, mime = 'application/octet-stream', base64, text, url, note }) {
    if (!name) throw new Error('attachment name is required');
    const created = now();
    if (url) {
      if (!/^https?:\/\//.test(url)) throw new Error('url must be http(s)');
      const id = 'att_' + sha(url).slice(0, 16);
      this.db.prepare('INSERT OR IGNORE INTO attachments (id, name, mime, size, url, note, created) VALUES (?,?,?,?,?,?,?)')
        .run(id, name, 'text/uri-list', 0, url, note || null, created);
      return this.getAttachment(id);
    }
    const buf = text != null ? Buffer.from(String(text), 'utf8') : Buffer.from(base64 || '', 'base64');
    if (!buf.length) throw new Error('attachment is empty');
    const hash = sha(buf);
    const existing = this.db.prepare('SELECT id FROM attachments WHERE sha256 = ?').get(hash);
    if (existing) return this.getAttachment(existing.id);
    fs.mkdirSync(this.attachmentDir, { recursive: true });
    const file = path.join(this.attachmentDir, hash);
    fs.writeFileSync(file, buf);
    const id = 'att_' + hash.slice(0, 16);
    this.db.prepare('INSERT INTO attachments (id, name, mime, size, sha256, path, note, created) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, name, mime, buf.length, hash, file, note || null, created);
    return this.getAttachment(id);
  }

  getAttachment(id) {
    return this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
  }

  // ---------- inbound from Balaji ----------
  postFromBalaji({ uid, content, targets = ['chatgpt', 'claude'], attachments = [], thread = 'main' }) {
    if (!content || !String(content).trim()) throw new Error('message is empty');
    targets = [...new Set(targets)].filter(t => t === 'chatgpt' || t === 'claude');
    if (!targets.length) throw new Error('choose at least one assistant');
    for (const a of attachments) if (!this.getAttachment(a)) throw new Error(`unknown attachment ${a}`);
    const { message, inserted } = this.insertMessage({
      uid, thread, sender: 'balaji', content, attachments, meta: { targets },
    });
    if (inserted) {
      for (const t of targets) this.addDelivery(message.uid, t);
      this.kick();
    }
    return { message, duplicate: !inserted };
  }

  // Balaji's stage actions from the UI. actor is fixed to balaji here.
  balajiAction(p) {
    const res = wf.apply(this.db, { ...p, actor: 'balaji' });
    this.system(`${res.ok ? 'ACCEPTED' : 'REFUSED'}: Balaji ${p.action} on ${p.item}${p.stage ? ` stage ${p.stage}` : ''}${res.ok ? '' : ` - ${res.reason}`}`,
      { meta: { action: p, result: res } });
    this.emit({ type: 'status' });
    return res;
  }

  // ---------- worker ----------
  kick() {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          while (await this.processOne()) { /* drain */ }
        } while (this.again);
      } catch (e) {
        this.system(`Internal error in message worker: ${e.message}`);
      } finally {
        this.running = null;
        this.emit({ type: 'idle' });
      }
    })();
    return this.running;
  }

  async idle() {
    while (this.running) await this.running;
  }

  pending() {
    return this.db.prepare(`SELECT d.message_uid, d.target, d.attempts, m.id FROM deliveries d
      JOIN messages m ON m.uid = d.message_uid WHERE d.status = 'pending' ORDER BY m.id, d.target`).all();
  }

  async processOne() {
    const d = this.pending()[0];
    if (!d) return false;
    const target = d.target;
    const adapter = this.adapters[target];
    const msg = this.getMessage(d.message_uid);

    // Crash recovery: the reply was stored but the outbox row not closed.
    // Close it instead of calling (and paying for) the assistant again.
    const stored = this.getMessage(`${target}:re:${msg.uid}`);
    if (stored) {
      this.setDelivery(msg.uid, target, { status: 'done', reply_uid: stored.uid });
      return true;
    }

    if (!adapter.configured) {
      this.setDelivery(msg.uid, target, { status: 'failed', error: 'not configured' });
      this.system(`${NAMES[target]} is not connected (missing ${adapter.missing.join(', ')}). Message #${msg.id} was not delivered to ${NAMES[target]}.`,
        { uid: `system:undelivered:${msg.uid}:${target}`, parent_uid: msg.uid });
      this.onUnavailable(target, 'not configured');
      return true;
    }

    const used = this.tokensToday();
    if (used >= this.cfg.dailyTokenBudget) {
      this.setDelivery(msg.uid, target, { status: 'skipped', error: 'daily token budget reached' });
      this.system(`Daily token budget reached (${used} of ${this.cfg.dailyTokenBudget}). Message #${msg.id} was not sent to ${NAMES[target]}. Balaji can raise APS_DAILY_TOKEN_BUDGET.`,
        { uid: `system:budget:${msg.uid}:${target}`, parent_uid: msg.uid });
      return true;
    }

    const ctx = this.buildContext(target, msg);
    let result;
    for (let attempt = d.attempts + 1; ; attempt++) {
      this.setDelivery(msg.uid, target, { attempts: attempt });
      this.setConnection(target, 'busy', `answering #${msg.id}`);
      try {
        result = await adapter.send(ctx);
        break;
      } catch (e) {
        const last = !e.transient || attempt >= this.cfg.maxAttempts;
        this.setConnection(target, 'error', e.message);
        if (last) {
          this.setDelivery(msg.uid, target, { status: 'failed', error: e.message });
          this.system(`${NAMES[target]} could not answer #${msg.id}: ${e.message}`,
            { uid: `system:failed:${msg.uid}:${target}`, parent_uid: msg.uid });
          this.onUnavailable(target, e.message);
          return true;
        }
        await sleep(this.cfg.retryDelayMs * attempt);
      }
    }

    this.setConnection(target, 'ok', `${adapter.label} - ${result.model}`);
    for (const id of wf.resumeAfterRecovery(this.db, target)) {
      this.system(`${id} resumed: ${NAMES[target]} is reachable again.`);
    }
    this.db.prepare('INSERT INTO usage (ts, provider, model, input_tokens, output_tokens, message_uid) VALUES (?,?,?,?,?,?)')
      .run(now(), target, result.model, result.usage.input, result.usage.output, msg.uid);

    let text = String(result.text || '').trim();
    const replyUid = `${target}:re:${msg.uid}`;
    // Live web research: a real ChatGPT reply without web search has retrieved
    // nothing, so its gate sources cannot be verified (empty list, not "unknown").
    const retrieved = Array.isArray(result.retrieved) ? result.retrieved
      : (target === 'chatgpt' && !adapter.simulated ? [] : undefined);
    if (text && text !== 'NO_REPLY' && Array.isArray(result.retrieved)) {
      const list = result.retrieved.slice(0, 15).map(r => `- ${r.title ? r.title + ' - ' : ''}${r.url}`).join('\n');
      text += `\n\n---\nWeb search: ${result.searches || 0} search${result.searches === 1 ? '' : 'es'} run.` +
        (list ? ` Sources retrieved in this reply:\n${list}` : ' No sources were retrieved in this reply.');
    }
    if (!text || text === 'NO_REPLY') {
      this.setDelivery(msg.uid, target, { status: 'done', error: 'no reply' });
      return true;
    }

    // Loop guard 1: identical content to one of this assistant's recent replies.
    const recent = this.db.prepare(`SELECT content_sha FROM messages WHERE thread = ? AND sender = ? ORDER BY id DESC LIMIT ?`)
      .all(msg.thread, target, this.cfg.dedupeWindow).map(r => r.content_sha);
    if (recent.includes(sha(norm(text)))) {
      this.setDelivery(msg.uid, target, { status: 'done', error: 'duplicate reply suppressed' });
      this.system(`${NAMES[target]} repeated an earlier reply to #${msg.id}; it was suppressed to stop a loop.`,
        { uid: `system:dup:${replyUid}`, parent_uid: msg.uid });
      return true;
    }

    const hop = msg.sender === 'balaji' ? 1 : msg.hop + 1;
    const { message: reply } = this.insertMessage({
      uid: replyUid, thread: msg.thread, sender: target, content: text, parent_uid: msg.uid, hop,
      meta: { model: result.model, usage: result.usage, simulated: !!adapter.simulated, ...(retrieved ? { retrieved, searches: result.searches || 0 } : {}) },
    });
    this.setDelivery(msg.uid, target, { status: 'done', reply_uid: reply.uid });

    this.applyActions(target, reply, retrieved);

    // Loop guard 2: hop limit for AI-to-AI handoffs.
    const other = OTHER[target];
    if (mentions(text).has(other)) {
      if (hop < this.cfg.maxHops) {
        this.addDelivery(reply.uid, other);
      } else {
        this.system(`AI-to-AI limit reached (${this.cfg.maxHops} replies since Balaji's last message). ${NAMES[other]} was not called; Balaji decides the next step.`,
          { uid: `system:hoplimit:${reply.uid}`, parent_uid: reply.uid });
      }
    }
    return true;
  }

  onUnavailable(provider, detail) {
    for (const id of wf.pauseForUnavailable(this.db, provider, detail)) {
      this.system(`${id} paused at a ${NAMES[provider]} approval stage because ${NAMES[provider]} is unavailable. The stage is paused, not bypassed.`);
    }
  }

  applyActions(actor, reply, retrieved) {
    const lines = [];
    const acts = parseBlocks(reply.content, 'aps-action');
    lines.push(...acts.errors.map(e => `REFUSED: ${e}`));
    for (const a of acts.items) {
      const res = wf.apply(this.db, {
        item: a.item, stage: a.stage, action: a.action, note: a.note, score: a.score,
        sources: a.sources, brief: a.brief, actor, message_uid: reply.uid, retrieved,
      });
      lines.push(res.ok
        ? `ACCEPTED: ${NAMES[actor]} ${a.action} on ${a.item} stage ${a.stage}. Now at stage ${res.item.current_stage} (${wf.STAGES[res.item.current_stage].name}), status ${res.item.status}.${res.warnings?.length ? ` Warning: ${res.warnings.join('; ')}` : ''}`
        : `REFUSED: ${NAMES[actor]} ${a.action || '?'} on ${a.item || '?'} stage ${a.stage ?? '?'} - ${res.reason}`);
    }
    const tasks = parseBlocks(reply.content, 'aps-task');
    lines.push(...tasks.errors.map(e => `REFUSED: ${e}`));
    for (const t of tasks.items) {
      if (actor !== 'claude') { lines.push('REFUSED: only Claude assigns work to Scout and James'); continue; }
      if (!['scout', 'james'].includes(String(t.agent).toLowerCase()) || !t.instruction) { lines.push('REFUSED: aps-task needs agent "scout" or "james" and an instruction'); continue; }
      this.db.prepare('INSERT INTO tasks (item_id, agent, instruction, message_uid, ts) VALUES (?,?,?,?,?)')
        .run(t.item || null, t.agent.toLowerCase(), String(t.instruction), reply.uid, now());
      lines.push(`RECORDED: task for ${t.agent} (no ${t.agent} executor is connected to this app; it is logged for follow-up).`);
    }
    if (lines.length) {
      this.system(lines.join('\n'), { uid: `system:actions:${reply.uid}`, parent_uid: reply.uid, thread: reply.thread });
      this.emit({ type: 'status' });
    }
  }

  // ---------- context ----------
  buildContext(target, msg) {
    const items = wf.listItems(this.db).filter(i => !['cancelled'].includes(i.status));
    const status = items.length ? items.map(i => {
      const st = wf.STAGES[i.current_stage];
      const last = wf.approvalsFor(this.db, i.id).filter(a => a.accepted).slice(-3)
        .map(a => `stage ${a.stage} ${a.action} by ${a.actor}${a.score != null ? ` score ${a.score}` : ''}`).join('; ');
      return `- ${i.id} "${i.title}": stage ${i.current_stage} ${st.name} (owner ${NAMES[st.owner]}), status ${i.status}` +
        (i.paused_reason ? ` [${i.paused_reason}]` : '') +
        (last ? `\n  recent: ${last}` : '') +
        (i.brief ? `\n  approved brief: ${i.brief.slice(0, 1500)}` : '');
    }).join('\n') : '(no production items)';

    const total = this.db.prepare('SELECT COUNT(*) c FROM messages WHERE thread = ? AND id <= ?').get(msg.thread, msg.id).c;
    const window = this.db.prepare('SELECT * FROM messages WHERE thread = ? AND id <= ? ORDER BY id DESC LIMIT ?')
      .all(msg.thread, msg.id, this.cfg.contextMessages).reverse().map(m => this.decode(m));

    const attIds = [...new Set(window.flatMap(m => m.attachments))];
    const attText = attIds.map(id => {
      const a = this.getAttachment(id);
      if (!a) return `[${id}] (missing)`;
      if (a.url) return `[${a.id}] ${a.name} - link ${a.url}${a.note ? ` - ${a.note}` : ''}`;
      let s = `[${a.id}] ${a.name} (${a.mime}, ${a.size} bytes)${a.note ? ` - ${a.note}` : ''}`;
      if (TEXT_MIME.test(a.mime) && a.path && fs.existsSync(a.path)) {
        const body = fs.readFileSync(a.path, 'utf8');
        s += `\n<<<\n${body.slice(0, this.cfg.attachmentInlineChars)}${body.length > this.cfg.attachmentInlineChars ? `\n[... ${body.length - this.cfg.attachmentInlineChars} more characters not sent]` : ''}\n>>>`;
      } else {
        s += ' - binary file, not sent; ask Balaji if you need its contents described';
      }
      return s;
    }).join('\n');

    const convo = window.map(m => {
      const c = m.content.length > this.cfg.maxCharsPerMessage
        ? m.content.slice(0, this.cfg.maxCharsPerMessage) + ` [... ${m.content.length - this.cfg.maxCharsPerMessage} more characters]`
        : m.content;
      const att = m.attachments.length ? ` (attachments: ${m.attachments.join(', ')})` : '';
      return `[#${m.id} ${m.ts.slice(0, 16).replace('T', ' ')}Z ${NAMES[m.sender]}]${att}\n${c}`;
    }).join('\n\n');

    const knowledge = this.knowledgeText();
    const prompt = (knowledge ? `PROJECT KNOWLEDGE (imported from Balaji's existing APS Solar Tech project; follow it)\n${knowledge}\n\n` : '') +
      `PRODUCTION STATUS\n${status}\n\n` +
      (attText ? `ATTACHMENTS AND REFERENCES\n${attText}\n\n` : '') +
      `CONVERSATION (latest ${window.length} of ${total} messages${total > window.length ? '; older ones omitted' : ''})\n${convo}\n\n` +
      `Reply to message #${msg.id} from ${NAMES[msg.sender]}, as ${NAMES[target]}.`;
    return { system: systemFor(target), prompt, lastMessage: msg, target };
  }

  knowledgeText() {
    const dir = this.cfg.knowledgeDir;
    if (!dir || !fs.existsSync(dir)) return '';
    const files = fs.readdirSync(dir).filter(f => /\.(md|txt)$/i.test(f)).sort();
    let out = '';
    for (const f of files) {
      out += `=== ${f} ===\n${fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, '').trim()}\n\n`;
    }
    out = out.trim();
    return out.length > this.cfg.knowledgeChars
      ? out.slice(0, this.cfg.knowledgeChars) + `\n[... ${out.length - this.cfg.knowledgeChars} more characters of project knowledge not sent; raise APS_KNOWLEDGE_CHARS to include them]`
      : out;
  }

  // ---------- status for the UI ----------
  status() {
    const conns = Object.fromEntries(this.db.prepare('SELECT * FROM connection_status').all().map(r => [r.provider, r]));
    const usage = this.db.prepare(`SELECT provider, model, SUM(input_tokens) input, SUM(output_tokens) output, COUNT(*) calls
      FROM usage GROUP BY provider, model`).all();
    return {
      connections: Object.fromEntries(['chatgpt', 'claude'].map(p => [p, {
        ...conns[p], label: this.adapters[p].label, model: this.adapters[p].model, simulated: !!this.adapters[p].simulated,
      }])),
      busy: !!this.running,
      pending: this.pending().length,
      tokensToday: this.tokensToday(),
      dailyTokenBudget: this.cfg.dailyTokenBudget,
      maxHops: this.cfg.maxHops,
      usage,
      items: wf.listItems(this.db).map(i => ({
        ...i, stage_name: wf.STAGES[i.current_stage].name, stage_owner: wf.STAGES[i.current_stage].owner,
        production_allowed: wf.productionAllowed(this.db, i.id).ok,
        approvals: wf.approvalsFor(this.db, i.id),
      })),
      stages: wf.STAGES,
      tasks: this.db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 50').all(),
      analytics: this.db.prepare('SELECT * FROM analytics ORDER BY id').all().map(a => ({ ...a, metrics: JSON.parse(a.metrics) })),
    };
  }

  // Real analytics only: source must say where numbers came from.
  recordAnalytics({ item, platform, checkpoint, metrics, source }) {
    if (!wf.getItem(this.db, item)) throw new Error('unknown item');
    if (!source || !String(source).trim()) throw new Error('source is required (e.g. "Instagram Insights screenshot", "YouTube Studio")');
    const allowed = ['views', 'likes', 'reach', 'avg_watch_time_s', 'retention_pct', 'shares', 'saves', 'comments', 'followers_gained', 'subscribers_gained', 'enquiries'];
    const clean = {};
    for (const [k, v] of Object.entries(metrics || {})) {
      if (!allowed.includes(k)) throw new Error(`unknown metric ${k}`);
      if (v === '' || v == null) continue; // missing stays missing, never filled in
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number`);
      clean[k] = n;
    }
    if (!Object.keys(clean).length) throw new Error('no metrics given');
    this.db.prepare(`INSERT INTO analytics (item_id, platform, checkpoint, metrics, source, recorded_by, ts) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(item_id, platform, checkpoint) DO UPDATE SET metrics=excluded.metrics, source=excluded.source, ts=excluded.ts`)
      .run(item, platform, checkpoint, JSON.stringify(clean), String(source), 'balaji', now());
    this.system(`Analytics recorded for ${item} - ${platform} ${checkpoint} (source: ${source}): ` +
      Object.entries(clean).map(([k, v]) => `${k} ${v}`).join(', '));
    return clean;
  }

  // ---------- events (for server-sent events) ----------
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(e) { for (const fn of this.listeners) { try { fn(e); } catch { /* listener gone */ } } }
}

module.exports = { Bridge, mentions, parseBlocks, DEFAULTS };
