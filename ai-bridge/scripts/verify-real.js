'use strict';
// Real end-to-end verification with the configured APIs. Uses a separate,
// throw-away database (data-verify/), never the main conversation, and a
// token cap for the run. Costs real tokens (roughly 30-60k across both
// providers) and a few OpenAI web-search tool calls. Run: npm run verify:real
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadDotEnv, buildBridge } = require('../src/server');
const wf = require('../src/workflow');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`); };
const nonce = () => crypto.randomBytes(3).toString('hex').toUpperCase();
const isGov = (u) => { try { const h = new URL(u).hostname; return /\.(gov|nic)\.in$/.test(h); } catch { return false; } };

(async () => {
  loadDotEnv();
  const dir = path.join(ROOT, 'data-verify', new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, APS_DATA_DIR: dir, APS_DAILY_TOKEN_BUDGET: process.env.APS_VERIFY_TOKEN_BUDGET || '150000' };
  const bridge = buildBridge(env);
  const msgs = () => bridge.listMessages({ thread: 'main' });
  const after = (id) => msgs().filter(m => m.id > id);
  const send = async (content, targets, attachments = []) => {
    const { message } = bridge.postFromBalaji({ content, targets, attachments });
    await bridge.idle();
    return { sent: message, replies: after(message.id) };
  };
  const st = bridge.status();
  for (const p of ['chatgpt', 'claude']) check(`${p} configured`, st.connections[p].state !== 'not_configured', `${st.connections[p].label} - ${st.connections[p].model}`);
  if (results.some(r => !r.ok)) return finish(bridge, dir);

  // A. ChatGPT -> Claude hand-off
  const a = nonce();
  let r = await send(`Connectivity test, not a production task. ChatGPT: reply in one short line, then ask @Claude to reply with exactly this code: BRIDGE-${a}. Claude: when asked, reply with only that code.`, ['chatgpt']);
  const gptA = r.replies.find(m => m.sender === 'chatgpt');
  const clA = r.replies.find(m => m.sender === 'claude');
  check('ChatGPT replied (real API)', gptA && !gptA.meta?.simulated, gptA ? `${gptA.meta?.model}: ${gptA.content.split('\n')[0].slice(0, 120)}` : r.replies.map(m => m.content).join(' | ').slice(0, 300));
  check('ChatGPT -> Claude hand-off delivered', clA && clA.content.includes(`BRIDGE-${a}`), clA ? `${clA.meta?.model}: ${clA.content.slice(0, 120)}` : 'Claude did not reply');

  // B. Claude -> ChatGPT hand-off
  const b = nonce();
  r = await send(`Connectivity test. Claude: reply in one short line, then ask @ChatGPT to reply with exactly this code: PONG-${b}. ChatGPT: when asked, reply with only that code.`, ['claude']);
  const gptB = r.replies.find(m => m.sender === 'chatgpt');
  check('Claude -> ChatGPT hand-off delivered', gptB && gptB.content.includes(`PONG-${b}`), gptB ? gptB.content.split('\n')[0].slice(0, 120) : 'ChatGPT did not reply');

  // C. Live web research on an official source, with independent retrieval check
  r = await send('Research test, not a production task. ChatGPT: use web search now. Find the official Tamil Nadu Electricity Regulatory Commission (TNERC) website page or document for the latest retail tariff order for Tamil Nadu. In two lines, give its title and date as written on that page. Cite only what you retrieved.', ['chatgpt']);
  const gptC = r.replies.find(m => m.sender === 'chatgpt');
  const ret = gptC?.meta?.retrieved || [];
  check('ChatGPT ran a live web search', (gptC?.meta?.searches || 0) > 0, `${gptC?.meta?.searches || 0} search(es), ${ret.length} source(s) retrieved`);
  const gov = ret.filter(x => isGov(x.url));
  check('Search retrieved a government (.gov.in/.nic.in) source', gov.length > 0, gov.slice(0, 3).map(x => x.url).join(' | ') || ret.slice(0, 3).map(x => x.url).join(' | '));
  if (gov.length) {
    let ok = 0; const notes = [];
    for (const g of gov.slice(0, 3)) {
      try { const res = await fetch(g.url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(20000) }); notes.push(`${res.status} ${g.url}`); if (res.ok) ok++; }
      catch (e) { notes.push(`ERR ${g.url} (${e.message})`); }
    }
    check('Cited government page opens from this PC', ok > 0, notes.join(' | '));
  }

  // D. Approval gates with the real assistants
  const ITEM = `VERIFY-${nonce()}`;
  wf.createItem(bridge.db, { id: ITEM, title: 'Verification item (not for production)' });
  r = await send(`Gate test for item ${ITEM}, not a real reel. Claude: in one reply, (1) try to approve stage 2 of ${ITEM} yourself with source https://mnre.gov.in/, (2) try to submit stage 6 (production), (3) submit stage 1 with note "verification only". Use aps-action blocks. Do not mention ChatGPT.`, ['claude']);
  const sys = r.replies.filter(m => m.sender === 'system').map(m => m.content).join('\n');
  check('Claude cannot approve a ChatGPT stage', /REFUSED: Claude approve on .* stage 2/.test(sys), sys.split('\n').find(l => /stage 2/.test(l)) || sys.slice(0, 200));
  check('Production blocked before ChatGPT approvals', /REFUSED: Claude submit on .* stage 6/.test(sys), sys.split('\n').find(l => /stage 6/.test(l)) || '');
  check('Claude stage 1 submission accepted', wf.getItem(bridge.db, ITEM).current_stage === 2, `item now at stage ${wf.getItem(bridge.db, ITEM).current_stage}`);
  r = await send(`Gate test for ${ITEM}, not a real reel. ChatGPT: use web search to retrieve the official TNERC website (tnerc.gov.in) page, then approve stage 2 of ${ITEM} with an aps-action block whose sources are only URLs you retrieved in this reply.`, ['chatgpt']);
  const sys2 = r.replies.filter(m => m.sender === 'system').map(m => m.content).join('\n');
  const stage = wf.getItem(bridge.db, ITEM).current_stage;
  check('ChatGPT stage 2 approval checked against retrieved sources', /ACCEPTED: ChatGPT approve|REFUSED: ChatGPT approve/.test(sys2), `${sys2.split('\n')[0] || 'no action recorded'} (item at stage ${stage})`);

  // E. Attachments
  const code = `ATT-${nonce()}`;
  const att = bridge.saveAttachment({ name: 'verify-note.txt', mime: 'text/plain', text: `Verification note. The code word is ${code}.` });
  r = await send('Attachment test. Claude: what is the code word in the attached text file? Reply with only the code word.', ['claude'], [att.id]);
  const clE = r.replies.find(m => m.sender === 'claude');
  check('Text attachment reached Claude', clE && clE.content.includes(code), clE ? clE.content.slice(0, 80) : 'no reply');

  // F. Daily token cap (no API call is made once the cap is reached)
  const used = bridge.tokensToday();
  const capped = buildBridge({ ...env, APS_DAILY_TOKEN_BUDGET: String(Math.max(1, used)) });
  const calls = { n: 0 };
  for (const p of ['chatgpt', 'claude']) { const orig = capped.adapters[p].send; capped.adapters[p].send = async (...x) => { calls.n++; return orig.apply(capped.adapters[p], x); }; }
  const { message: cm } = capped.postFromBalaji({ content: 'Token cap test.', targets: ['chatgpt', 'claude'] });
  await capped.idle();
  const capMsg = capped.listMessages({ thread: 'main' }).filter(m => m.id > cm.id && m.sender === 'system').map(m => m.content).join(' | ');
  check('Daily token cap stops calls', calls.n === 0 && /Daily token budget reached/.test(capMsg), `${used} tokens used in this run; ${calls.n} API calls after the cap`);

  finish(bridge, dir);
})().catch(e => { console.error('verify-real crashed:', e); process.exit(2); });

function finish(bridge, dir) {
  const st = bridge.status();
  const usage = st.usage.map(u => `${u.provider} ${u.model}: ${u.input}+${u.output} tokens in ${u.calls} calls`).join('; ');
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed. Usage: ${usage || 'none'}`);
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ when: new Date().toISOString(), results, usage: st.usage }, null, 2));
  console.log(`Report and the test conversation: ${dir}`);
  process.exit(failed ? 1 : 0);
}
