'use strict';
// Loop prevention, duplicate prevention, outages, budget, analytics rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const wf = require('../src/workflow');
const { mockAdapter, openaiAdapter, AdapterError } = require('../src/adapters');
const { scripted, makeBridge, action } = require('./helpers');

test('same uid sent twice is stored and delivered once', async () => {
  const chatgpt = scripted('chatgpt', ['ok A']);
  const claude = scripted('claude', ['ok B']);
  const { bridge } = makeBridge({ chatgpt, claude });
  const a = bridge.postFromBalaji({ uid: 'balaji:x', content: 'hello' });
  const b = bridge.postFromBalaji({ uid: 'balaji:x', content: 'hello' });
  await bridge.idle();
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(bridge.listMessages().filter(m => m.sender === 'balaji').length, 1);
  assert.equal(chatgpt.calls.length, 1);
  assert.equal(claude.calls.length, 1);
});

test('two assistants that keep @-mentioning each other stop at the hop limit', async () => {
  let n = 0;
  const pingpong = (name, other) => mockAdapter(name, async () => `reply ${++n} @${other}`);
  const chatgpt = pingpong('chatgpt', 'Claude');
  const claude = pingpong('claude', 'ChatGPT');
  const { bridge } = makeBridge({ chatgpt, claude, config: { maxHops: 3 } });
  bridge.postFromBalaji({ uid: 'balaji:loop', content: 'talk', targets: ['chatgpt'] });
  await bridge.idle();
  const ai = bridge.listMessages().filter(m => m.sender === 'chatgpt' || m.sender === 'claude');
  assert.equal(ai.length, 3, 'exactly maxHops AI replies');
  assert.deepEqual(ai.map(m => m.hop), [1, 2, 3]);
  assert.ok(bridge.listMessages().some(m => /AI-to-AI limit reached/.test(m.content)));
});

test('a repeated identical reply is suppressed', async () => {
  const same = (p, other) => mockAdapter(p, async () => `I agree @${other}`);
  const { bridge } = makeBridge({ chatgpt: same('chatgpt', 'Claude'), claude: same('claude', 'ChatGPT'), config: { maxHops: 10 } });
  bridge.postFromBalaji({ uid: 'balaji:1', content: 'x', targets: ['chatgpt'] });
  await bridge.idle();
  const ai = bridge.listMessages().filter(m => m.sender !== 'balaji' && m.sender !== 'system');
  assert.equal(ai.length, 2, 'third reply repeats ChatGPT and is dropped');
  assert.ok(bridge.listMessages().some(m => /suppressed to stop a loop/.test(m.content)));
});

test('NO_REPLY stores nothing', async () => {
  const { bridge } = makeBridge({ chatgpt: scripted('chatgpt', ['NO_REPLY']), claude: scripted('claude', ['fine']) });
  bridge.postFromBalaji({ uid: 'balaji:n', content: 'fyi' });
  await bridge.idle();
  assert.deepEqual(bridge.listMessages().map(m => m.sender), ['balaji', 'claude']);
});

test('ChatGPT outage pauses its approval stage instead of bypassing it, then resumes', async () => {
  let down = true;
  const chatgpt = mockAdapter('chatgpt', async () => {
    if (down) throw new AdapterError('OpenAI 503: overloaded', { transient: true, status: 503 });
    return 'Back.';
  });
  const claude = scripted('claude', [
    'Research done @ChatGPT\n' + action({ item: 'T1', stage: 1, action: 'submit' }),
    'Trying anyway\n' + action({ item: 'T1', stage: 2, action: 'approve', sources: [{ url: 'https://mnre.gov.in/' }] }),
  ]);
  const { bridge, db } = makeBridge({ chatgpt, claude, config: { maxAttempts: 2 } });
  wf.createItem(db, { id: 'T1', title: 'test item' });
  bridge.postFromBalaji({ uid: 'balaji:go', content: 'go', targets: ['claude'] });
  await bridge.idle();
  assert.equal(chatgpt.calls.length, 2, 'retried a transient error once');
  let item = wf.getItem(db, 'T1');
  assert.equal(item.status, 'paused');
  assert.match(item.paused_reason, /chatgpt unavailable/);
  assert.equal(bridge.status().connections.chatgpt.state, 'error');

  bridge.postFromBalaji({ uid: 'balaji:go2', content: 'Claude, carry on', targets: ['claude'] });
  await bridge.idle();
  assert.equal(wf.getItem(db, 'T1').current_stage, 2, 'Claude could not approve stage 2 while ChatGPT was down');

  down = false;
  bridge.postFromBalaji({ uid: 'balaji:go3', content: 'ChatGPT, are you back?', targets: ['chatgpt'] });
  await bridge.idle();
  item = wf.getItem(db, 'T1');
  assert.equal(item.status, 'active');
  assert.equal(bridge.status().connections.chatgpt.state, 'ok');
});

test('an unconfigured provider is reported, never faked', async () => {
  const chatgpt = openaiAdapter({}); // no key
  const { bridge, db } = makeBridge({ chatgpt, claude: scripted('claude', ['hi']) });
  wf.createItem(db, { id: 'T2', title: 't' });
  wf.apply(db, { item: 'T2', stage: 1, action: 'submit', actor: 'claude' });
  assert.equal(bridge.status().connections.chatgpt.state, 'not_configured');
  bridge.postFromBalaji({ uid: 'balaji:u', content: 'hello both' });
  await bridge.idle();
  const ms = bridge.listMessages();
  assert.equal(ms.filter(m => m.sender === 'chatgpt').length, 0);
  assert.ok(ms.some(m => /ChatGPT is not connected \(missing OPENAI_API_KEY, APS_OPENAI_MODEL\)/.test(m.content)));
  assert.equal(wf.getItem(db, 'T2').status, 'paused');
});

test('daily token budget stops further calls', async () => {
  const big = mockAdapter('chatgpt', async () => 'x'.repeat(4000));
  const { bridge } = makeBridge({ chatgpt: big, claude: scripted('claude', []), config: { dailyTokenBudget: 500 } });
  bridge.postFromBalaji({ uid: 'balaji:b1', content: 'one', targets: ['chatgpt'] });
  await bridge.idle();
  bridge.postFromBalaji({ uid: 'balaji:b2', content: 'two', targets: ['chatgpt'] });
  await bridge.idle();
  assert.equal(big.calls.length, 1);
  assert.ok(bridge.listMessages().some(m => /Daily token budget reached/.test(m.content)));
});

test('stage rules: sources, brief, minimum score, owner-only controls', () => {
  const { db } = makeBridge({ chatgpt: scripted('chatgpt', []), claude: scripted('claude', []) });
  wf.createItem(db, { id: 'R', title: 'rules' });
  const act = (p) => wf.apply(db, { item: 'R', ...p });
  assert.equal(act({ stage: 1, action: 'submit', actor: 'claude' }).ok, true);
  assert.match(act({ stage: 2, action: 'approve', actor: 'chatgpt' }).reason, /needs source references/);
  const w = act({ stage: 2, action: 'approve', actor: 'chatgpt', sources: [{ url: 'https://some-blog.example/' }] });
  assert.equal(w.ok, true);
  assert.match(w.warnings[0], /government\/primary domain/);
  assert.match(act({ stage: 3, action: 'approve', actor: 'chatgpt', sources: [{ url: 'https://pib.gov.in/' }] }).reason, /content brief/);
  assert.equal(act({ stage: 3, action: 'approve', actor: 'chatgpt', sources: [{ url: 'https://pib.gov.in/' }], brief: 'hook, retention, facts, sources listed' }).ok, true);
  assert.equal(act({ stage: 4, action: 'submit', actor: 'claude' }).ok, true);
  assert.equal(act({ stage: 5, action: 'approve', actor: 'chatgpt' }).ok, true);
  assert.equal(act({ stage: 6, action: 'submit', actor: 'claude' }).ok, true);
  assert.equal(act({ stage: 7, action: 'approve', actor: 'chatgpt', score: 91 }).ok, true);
  assert.match(act({ stage: 9, action: 'approve', actor: 'chatgpt', score: 89 }).reason, /at least 90/);
  assert.match(act({ action: 'pause', actor: 'claude' }).reason, /only Balaji/);
  assert.equal(act({ stage: 9, action: 'approve', actor: 'chatgpt', score: 90 }).ok, true);
  assert.match(act({ stage: 10, action: 'approve', actor: 'claude' }).reason, /belongs to balaji/);
});

test('too many correction cycles pause the item for Balaji', () => {
  const { db } = makeBridge({ chatgpt: scripted('chatgpt', []), claude: scripted('claude', []) });
  wf.createItem(db, { id: 'C', title: 'c' });
  const act = (p) => wf.apply(db, { item: 'C', ...p });
  act({ stage: 1, action: 'submit', actor: 'claude' });
  act({ stage: 2, action: 'approve', actor: 'chatgpt', sources: [{ url: 'https://mnre.gov.in/' }] });
  act({ stage: 3, action: 'approve', actor: 'chatgpt', sources: [{ url: 'https://mnre.gov.in/' }], brief: 'a sufficiently long brief text' });
  act({ stage: 4, action: 'submit', actor: 'claude' });
  act({ stage: 5, action: 'approve', actor: 'chatgpt' });
  act({ stage: 6, action: 'submit', actor: 'claude' });
  for (let i = 0; i < 3; i++) {
    assert.equal(act({ stage: 7, action: 'request_changes', actor: 'chatgpt', score: 70 }).ok, true);
    assert.equal(act({ stage: 8, action: 'submit', actor: 'claude' }).ok, true);
  }
  act({ stage: 7, action: 'request_changes', actor: 'chatgpt', score: 70 });
  const item = wf.getItem(db, 'C');
  assert.equal(item.status, 'paused');
  assert.match(item.paused_reason, /correction cycles/);
});

test('analytics: real numbers with a source only; missing stays missing', () => {
  const { bridge, db } = makeBridge({ chatgpt: scripted('chatgpt', []), claude: scripted('claude', []) });
  wf.createItem(db, { id: 'A', title: 'a' });
  assert.throws(() => bridge.recordAnalytics({ item: 'A', platform: 'instagram', checkpoint: '24h', metrics: { views: 10 } }), /source is required/);
  assert.throws(() => bridge.recordAnalytics({ item: 'A', platform: 'instagram', checkpoint: '24h', metrics: { virality: 3 }, source: 'x' }), /unknown metric/);
  const m = bridge.recordAnalytics({ item: 'A', platform: 'instagram', checkpoint: '24h', metrics: { views: 1200, saves: '' }, source: 'Instagram Insights' });
  assert.deepEqual(m, { views: 1200 });
});

test('assistants cannot assign Scout/James work unless they are Claude', async () => {
  const { bridge, db } = makeBridge({
    chatgpt: scripted('chatgpt', ['```aps-task\n{"agent":"james","instruction":"edit"}\n```']),
    claude: scripted('claude', ['NO_REPLY']),
  });
  bridge.postFromBalaji({ uid: 'balaji:t', content: 'x' });
  await bridge.idle();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
  assert.ok(bridge.listMessages().some(m => /only Claude assigns work/.test(m.content)));
});
