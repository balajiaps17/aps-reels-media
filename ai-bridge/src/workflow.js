'use strict';
// The 10-stage editorial workflow. Every stage change goes through apply(),
// which checks WHO is acting and WHETHER the item is at that stage. Claude
// cannot act on ChatGPT's stages, nothing can skip ahead, and every attempt
// (accepted or refused) is written to the approvals table.
const { now } = require('./db');

const STAGES = {
  1:  { name: 'Research and topic discovery',                          owner: 'claude',  type: 'work' },
  2:  { name: 'Factual verification and topic approval',               owner: 'chatgpt', type: 'gate', needSources: true },
  3:  { name: 'Content brief, sources, hook and retention',            owner: 'chatgpt', type: 'gate', needSources: true, needBrief: true },
  4:  { name: 'Script and storyboard preparation',                     owner: 'claude',  type: 'work' },
  5:  { name: 'Script approval',                                       owner: 'chatgpt', type: 'gate' },
  6:  { name: 'Video production',                                      owner: 'claude',  type: 'work' },
  7:  { name: 'Final video and thumbnail audit',                       owner: 'chatgpt', type: 'gate', needScore: true },
  8:  { name: 'Corrections',                                           owner: 'claude',  type: 'work' },
  9:  { name: 'Editorial clearance',                                   owner: 'chatgpt', type: 'gate', needScore: true, minScore: 90 },
  10: { name: "Balaji's publishing authorisation",                     owner: 'balaji',  type: 'gate' },
};

// Where "request_changes" sends the item back to.
const SEND_BACK = { 2: 1, 5: 4, 7: 8, 9: 8, 10: 8 };

// Domains treated as primary sources (section 6 of the brief). Others are
// accepted but flagged so ChatGPT and Balaji can see it.
const PRIMARY_DOMAINS = [
  'mnre.gov.in', 'pmsuryaghar.gov.in', 'pib.gov.in', 'powermin.gov.in', 'cea.nic.in',
  'cercind.gov.in', 'tnerc.gov.in', 'tnpdcl.org', 'tangedco.org', 'tnebltd.gov.in',
  'teda.in', 'bis.gov.in', 'egazette.gov.in', 'egazette.nic.in', 'tn.gov.in',
  'india.gov.in', 'solarrooftop.gov.in',
];

const MAX_CORRECTION_CYCLES = Number(process.env.APS_MAX_CORRECTION_CYCLES || 3);

// Compare URLs by host and path only (no scheme, www, query, fragment or
// trailing slash), so tracking parameters do not break a match.
function urlKey(url) {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase().replace(/^www\./, '') + decodeURIComponent(u.pathname).replace(/\/+$/, '');
  } catch { return String(url); }
}

function isPrimary(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return PRIMARY_DOMAINS.some(d => host === d || host.endsWith('.' + d)) || host.endsWith('.gov.in') || host.endsWith('.nic.in');
  } catch { return false; }
}

function getItem(db, id) {
  return db.prepare('SELECT * FROM items WHERE id = ?').get(id);
}

function createItem(db, { id, title }) {
  if (!id || !title) throw new Error('id and title are required');
  const t = now();
  db.prepare('INSERT OR IGNORE INTO items (id, title, created, updated) VALUES (?,?,?,?)').run(id, title, t, t);
  return getItem(db, id);
}

function listItems(db) {
  return db.prepare("SELECT * FROM items ORDER BY created").all();
}

function approvalsFor(db, itemId) {
  return db.prepare('SELECT * FROM approvals WHERE item_id = ? ORDER BY id').all(itemId)
    .map(a => ({ ...a, sources: JSON.parse(a.sources), warnings: JSON.parse(a.warnings), accepted: !!a.accepted }));
}

function hasAccepted(db, itemId, stage, action) {
  return !!db.prepare('SELECT 1 FROM approvals WHERE item_id=? AND stage=? AND action=? AND accepted=1').get(itemId, stage, action);
}

// Is final production allowed? Only with an approved brief (3) and script (5).
function productionAllowed(db, itemId) {
  const item = getItem(db, itemId);
  if (!item) return { ok: false, reason: 'unknown item' };
  if (!hasAccepted(db, itemId, 3, 'approve')) return { ok: false, reason: 'no approved ChatGPT content brief (stage 3)' };
  if (!hasAccepted(db, itemId, 5, 'approve')) return { ok: false, reason: 'script not approved by ChatGPT (stage 5)' };
  if (item.status !== 'active') return { ok: false, reason: `item is ${item.status}` };
  return { ok: true };
}

function record(db, a) {
  db.prepare(`INSERT INTO approvals (item_id, stage, action, actor, ts, note, score, sources, message_uid, accepted, reason, warnings)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(a.item_id, a.stage ?? null, a.action, a.actor, now(), a.note ?? null, a.score ?? null,
         JSON.stringify(a.sources || []), a.message_uid ?? null, a.accepted ? 1 : 0, a.reason ?? null,
         JSON.stringify(a.warnings || []));
}

function setItem(db, id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE items SET ${keys.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE id = ?`)
    .run(...keys.map(k => fields[k]), now(), id);
}

/**
 * Apply one stage action.
 * @param {object} p { item, stage, action, actor, note, score, sources, brief, message_uid }
 *   actor is set by the caller from the authenticated channel, never from text.
 * @returns {{ok:boolean, reason?:string, item?:object, warnings?:string[]}}
 */
function apply(db, p) {
  const refuse = (reason) => {
    record(db, { ...p, item_id: p.item, accepted: false, reason });
    return { ok: false, reason };
  };
  const item = getItem(db, p.item);
  if (!item) return refuse(`unknown item "${p.item}"`);

  // Owner controls: pause / resume / cancel at any stage.
  if (['pause', 'resume', 'cancel'].includes(p.action)) {
    if (p.actor !== 'balaji') return refuse(`only Balaji can ${p.action} an item`);
    if (p.action === 'pause') setItem(db, item.id, { status: 'paused', paused_reason: p.note || 'paused by Balaji' });
    if (p.action === 'resume') {
      if (item.status !== 'paused') return refuse('item is not paused');
      setItem(db, item.id, { status: 'active', paused_reason: null });
    }
    if (p.action === 'cancel') setItem(db, item.id, { status: 'cancelled' });
    record(db, { ...p, item_id: item.id, stage: item.current_stage, accepted: true });
    return { ok: true, item: getItem(db, item.id) };
  }

  if (item.status !== 'active') return refuse(`item is ${item.status}${item.paused_reason ? ` (${item.paused_reason})` : ''}; no stage can advance`);

  const stage = Number(p.stage);
  const def = STAGES[stage];
  if (!def) return refuse(`no such stage ${p.stage}`);
  if (p.actor !== def.owner) return refuse(`stage ${stage} (${def.name}) belongs to ${def.owner}; ${p.actor} cannot action it`);
  if (stage !== item.current_stage) return refuse(`item is at stage ${item.current_stage} (${STAGES[item.current_stage].name}); stage ${stage} cannot be actioned now`);

  const warnings = [];
  const sources = Array.isArray(p.sources) ? p.sources : [];

  if (def.type === 'work') {
    if (p.action !== 'submit') return refuse(`stage ${stage} is a work stage; the only action is "submit"`);
    if (stage === 6) {
      const gate = productionAllowed(db, item.id);
      if (!gate.ok) return refuse(`production blocked: ${gate.reason}`);
    }
    // Corrections go back for a fresh audit; other work moves forward one.
    const next = stage === 8 ? 7 : stage + 1;
    setItem(db, item.id, { current_stage: next });
    record(db, { ...p, item_id: item.id, stage, sources, accepted: true });
    return { ok: true, item: getItem(db, item.id) };
  }

  // Gate stages.
  if (p.action === 'approve') {
    if (def.needSources) {
      if (!sources.length) return refuse(`stage ${stage} approval needs source references (primary sources: MNRE, PIB, TNERC, ...)`);
      const bad = sources.filter(s => !s || typeof s.url !== 'string' || !/^https?:\/\//.test(s.url));
      if (bad.length) return refuse('every source needs an http(s) url');
      if (!sources.some(s => isPrimary(s.url))) warnings.push('none of the sources is on a recognised government/primary domain');
      // When the reply came with a record of what web search retrieved, every
      // cited source must be among those pages: no citing from memory.
      if (Array.isArray(p.retrieved)) {
        const got = new Set(p.retrieved.map(r => urlKey(r.url)));
        const missing = sources.filter(s => !got.has(urlKey(s.url))).map(s => s.url);
        if (missing.length) return refuse(`stage ${stage} sources must be pages retrieved by web search in this same reply; not retrieved: ${missing.join(', ')}`);
      }
    }
    if (def.needBrief) {
      if (!p.brief || String(p.brief).trim().length < 20) return refuse('stage 3 approval must include the content brief (hook, retention plan, key facts)');
    }
    if (def.needScore) {
      const s = Number(p.score);
      if (!Number.isFinite(s) || s < 0 || s > 100) return refuse(`stage ${stage} needs an editorial quality score 0-100`);
      if (def.minScore && s < def.minScore) return refuse(`editorial clearance needs a score of at least ${def.minScore}; got ${s}. Request changes instead.`);
    }
    const fields = {};
    if (def.needBrief) fields.brief = String(p.brief);
    if (stage === 7) {
      fields.current_stage = 9; // audit passed with no corrections: stage 8 not needed
      record(db, { item_id: item.id, stage: 8, action: 'skipped', actor: 'system', note: 'audit passed without corrections', accepted: true, message_uid: p.message_uid });
    } else if (stage === 10) {
      fields.status = 'authorised';
    } else {
      fields.current_stage = stage + 1;
    }
    setItem(db, item.id, fields);
    record(db, { ...p, item_id: item.id, stage, sources, accepted: true, warnings });
    return { ok: true, item: getItem(db, item.id), warnings };
  }

  if (p.action === 'request_changes') {
    const back = SEND_BACK[stage];
    if (!back) return refuse(`stage ${stage} has no "request_changes"; use approve or reject`);
    const fields = { current_stage: back };
    if (back === 8) {
      const cycles = item.correction_cycles + 1;
      fields.correction_cycles = cycles;
      if (cycles > MAX_CORRECTION_CYCLES) {
        fields.status = 'paused';
        fields.paused_reason = `more than ${MAX_CORRECTION_CYCLES} correction cycles; Balaji to decide`;
      }
    }
    setItem(db, item.id, fields);
    record(db, { ...p, item_id: item.id, stage, sources, accepted: true });
    return { ok: true, item: getItem(db, item.id) };
  }

  if (p.action === 'reject') {
    if (![2, 10].includes(stage)) return refuse('reject is only for topic approval (2) or publishing (10); use request_changes');
    setItem(db, item.id, { status: 'rejected' });
    record(db, { ...p, item_id: item.id, stage, sources, accepted: true });
    return { ok: true, item: getItem(db, item.id) };
  }

  return refuse(`unknown action "${p.action}" for gate stage ${stage}`);
}

// Pause any item waiting on ChatGPT when ChatGPT cannot be reached. Approval
// stages are paused, never bypassed. Returns ids paused.
function pauseForUnavailable(db, provider, detail) {
  const paused = [];
  for (const item of listItems(db)) {
    if (item.status === 'active' && STAGES[item.current_stage].owner === provider) {
      setItem(db, item.id, { status: 'paused', paused_reason: `${provider} unavailable: ${detail}` });
      record(db, { item_id: item.id, stage: item.current_stage, action: 'pause', actor: 'system', note: `${provider} unavailable`, accepted: true });
      paused.push(item.id);
    }
  }
  return paused;
}

// Resume items that were paused only because a provider was down.
function resumeAfterRecovery(db, provider) {
  const resumed = [];
  for (const item of listItems(db)) {
    if (item.status === 'paused' && (item.paused_reason || '').startsWith(`${provider} unavailable`)) {
      setItem(db, item.id, { status: 'active', paused_reason: null });
      record(db, { item_id: item.id, stage: item.current_stage, action: 'resume', actor: 'system', note: `${provider} reachable again`, accepted: true });
      resumed.push(item.id);
    }
  }
  return resumed;
}

module.exports = {
  STAGES, PRIMARY_DOMAINS, apply, createItem, getItem, listItems, approvalsFor,
  productionAllowed, pauseForUnavailable, resumeAfterRecovery, isPrimary,
};
