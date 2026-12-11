'use strict';
// Live-research rules: ChatGPT's web search results are parsed, shown in the
// conversation, and gate sources must be pages it actually retrieved.
// Uses stand-ins and a fake fetch; no real API is called.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const wf = require('../src/workflow');
const { openaiAdapter, parseResponses } = require('../src/adapters');
const { scripted, makeBridge, action, tmpDir } = require('./helpers');

const SAMPLE = {
  model: 'test-model',
  status: 'completed',
  usage: { input_tokens: 120, output_tokens: 40 },
  output: [
    { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'TNERC tariff order', sources: [{ type: 'url', url: 'https://www.tnerc.gov.in/orders/2025/TO6.pdf' }, { type: 'url', url: 'https://pib.gov.in/release?id=1' }] } },
    { type: 'message', content: [{ type: 'output_text', text: 'The order is dated 30.06.2025.', annotations: [
      { type: 'url_citation', url: 'https://www.tnerc.gov.in/orders/2025/TO6.pdf', title: 'TNERC Tariff Order 6', start_index: 0, end_index: 10 },
      { type: 'url_citation', url: 'https://mnre.gov.in/notice?utm_source=openai', title: 'MNRE notice', start_index: 11, end_index: 20 },
    ] }] },
  ],
};

test('Responses output is parsed into text, usage and the retrieved sources', () => {
  const r = parseResponses(SAMPLE, 'fallback');
  assert.equal(r.text, 'The order is dated 30.06.2025.');
  assert.deepEqual(r.usage, { input: 120, output: 40 });
  assert.equal(r.searches, 1);
  assert.deepEqual(r.retrieved.map(x => x.url).sort(), [
    'https://mnre.gov.in/notice?utm_source=openai', 'https://pib.gov.in/release?id=1', 'https://www.tnerc.gov.in/orders/2025/TO6.pdf']);
});

test('ChatGPT adapter calls the Responses API with the web_search tool', async () => {
  const realFetch = global.fetch;
  let seen;
  global.fetch = async (url, init) => { seen = { url, body: JSON.parse(init.body), auth: init.headers.authorization }; return { ok: true, json: async () => SAMPLE }; };
  try {
    const a = openaiAdapter({ OPENAI_API_KEY: 'test-key', APS_OPENAI_MODEL: 'test-model' });
    assert.equal(a.webSearch, true);
    const r = await a.send({ system: 'sys', prompt: 'p' });
    assert.equal(seen.url, 'https://api.openai.com/v1/responses');
    assert.equal(seen.body.tools[0].type, 'web_search');
    assert.deepEqual(seen.body.include, ['web_search_call.action.sources']);
    assert.equal(seen.body.instructions, 'sys');
    assert.equal(r.retrieved.length, 3);
    const off = openaiAdapter({ OPENAI_API_KEY: 'k', APS_OPENAI_MODEL: 'm', APS_OPENAI_WEB_SEARCH: '0' });
    global.fetch = async (url, init) => { seen = { url }; return { ok: true, json: async () => ({ model: 'm', choices: [{ message: { content: 'hi' } }], usage: {} }) }; };
    await off.send({ system: 's', prompt: 'p' });
    assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
  } finally { global.fetch = realFetch; }
});

test('stage 2 sources must be pages retrieved by web search in the same reply', async () => {
  const ITEM = 'APS-RESEARCH';
  const chatgpt = scripted('chatgpt', [
    // cites a page it did not retrieve: refused
    { text: 'Approving.\n' + action({ item: ITEM, stage: 2, action: 'approve', sources: [{ url: 'https://mnre.gov.in/made-up-page' }] }),
      retrieved: [{ url: 'https://www.tnerc.gov.in/orders/2025/TO6.pdf', title: 'TNERC' }], searches: 1 },
    // cites what it retrieved (tracking parameter and www differ): accepted
    { text: 'Approving with the order.\n' + action({ item: ITEM, stage: 2, action: 'approve', sources: [{ url: 'https://tnerc.gov.in/orders/2025/TO6.pdf?utm_source=openai' }] }),
      retrieved: [{ url: 'https://www.tnerc.gov.in/orders/2025/TO6.pdf', title: 'TNERC' }], searches: 1 },
  ]);
  const claude = scripted('claude', ['Research submitted.\n' + action({ item: ITEM, stage: 1, action: 'submit' })]);
  const { bridge, db } = makeBridge({ chatgpt, claude });
  wf.createItem(db, { id: ITEM, title: 'research rules' });
  bridge.postFromBalaji({ content: 'Start', targets: ['claude'] }); await bridge.idle();
  bridge.postFromBalaji({ content: 'Verify', targets: ['chatgpt'] }); await bridge.idle();
  assert.equal(wf.getItem(db, ITEM).current_stage, 2, 'unretrieved source must not pass the gate');
  const msgs = bridge.listMessages({ thread: 'main' });
  const all = (Array.isArray(msgs) ? msgs : msgs.messages || []).map(m => m.content).join('\n');
  assert.match(all, /not retrieved: https:\/\/mnre\.gov\.in\/made-up-page/);
  assert.match(all, /Sources retrieved in this reply:\n- TNERC - https:\/\/www\.tnerc\.gov\.in/);
  bridge.postFromBalaji({ content: 'Verify again', targets: ['chatgpt'] }); await bridge.idle();
  assert.equal(wf.getItem(db, ITEM).current_stage, 3, 'retrieved source passes stage 2');
});

test('a real (non-simulated) ChatGPT reply without web search cannot pass a source gate', async () => {
  const ITEM = 'APS-NOSEARCH';
  const noSearch = { provider: 'chatgpt', label: 'ChatGPT (no search)', model: 'm', configured: true, missing: [],
    async send() { return { text: action({ item: ITEM, stage: 2, action: 'approve', sources: [{ url: 'https://mnre.gov.in/' }] }), model: 'm', usage: { input: 1, output: 1 } }; } };
  const claude = scripted('claude', ['ok\n' + action({ item: ITEM, stage: 1, action: 'submit' })]);
  const { bridge, db } = makeBridge({ chatgpt: noSearch, claude });
  wf.createItem(db, { id: ITEM, title: 'no search' });
  bridge.postFromBalaji({ content: 'Start', targets: ['claude'] }); await bridge.idle();
  bridge.postFromBalaji({ content: 'Verify', targets: ['chatgpt'] }); await bridge.idle();
  assert.equal(wf.getItem(db, ITEM).current_stage, 2);
});

test('project knowledge files are sent with every request, capped', async () => {
  const dir = tmpDir();
  const kdir = path.join(dir, 'knowledge');
  fs.mkdirSync(kdir);
  fs.writeFileSync(path.join(kdir, '01-instructions.md'), 'KNOWLEDGE MARKER: reply in Thanglish.');
  fs.writeFileSync(path.join(kdir, '02-history.txt'), 'x'.repeat(500));
  const seen = [];
  const claude = scripted('claude', [(ctx) => { seen.push(ctx.prompt); return 'ok'; }]);
  const chatgpt = scripted('chatgpt', [(ctx) => { seen.push(ctx.prompt); return 'ok'; }]);
  const { bridge } = makeBridge({ chatgpt, claude, dir, config: { knowledgeDir: kdir, knowledgeChars: 200 } });
  bridge.postFromBalaji({ content: 'hello', targets: ['chatgpt', 'claude'] }); await bridge.idle();
  assert.equal(seen.length, 2);
  for (const p of seen) {
    assert.match(p, /PROJECT KNOWLEDGE/);
    assert.match(p, /KNOWLEDGE MARKER/);
    assert.match(p, /more characters of project knowledge not sent/);
  }
});
