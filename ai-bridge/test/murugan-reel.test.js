'use strict';
// First integration test: the Murugan Anna midday solar shutdown reel, taken
// through all 10 approval stages with scripted stand-ins for both assistants.
// The stand-ins contain no factual claims; source URLs are official site home
// pages used only to exercise the "sources required" rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const wf = require('../src/workflow');
const { scripted, makeBridge, action, task } = require('./helpers');

const ITEM = 'APS-MURUGAN-MIDDAY';

test('Murugan Anna midday solar shutdown reel: full gated run', async () => {
  const chatgpt = scripted('chatgpt', [
    // 1: answers Balaji's kickoff; does not hand off, so nothing loops
    'Noted. I will verify once Claude submits the research and topic options.',
    // 2: receives Claude's research; approves topic + brief; instructs Claude
    (ctx) => {
      assert.match(ctx.prompt, /TOPIC OPTIONS FROM SCOUT/, 'ChatGPT must receive Claude\'s submission');
      return 'Verified. Topic approved with brief.\n@Claude follow the brief: open on Murugan Anna at noon, no claim without the TNPDCL source.\n' +
        action([
          { item: ITEM, stage: 2, action: 'approve', note: 'topic verified', sources: [{ title: 'TNPDCL', url: 'https://www.tnpdcl.org/' }, { title: 'MNRE', url: 'https://mnre.gov.in/' }] },
          { item: ITEM, stage: 3, action: 'approve', brief: 'Hook: Murugan Anna sees his inverter switch off at noon. Retention: reveal the reason at 0:08. Use only facts from the cited official sources.', sources: [{ title: 'TNPDCL', url: 'https://www.tnpdcl.org/' }] },
        ]);
    },
    // 3: script review (Balaji asked ChatGPT only)
    'Script approved.\n' + action({ item: ITEM, stage: 5, action: 'approve', note: 'hook lands in first second' }),
    // 4: first audit: corrections needed
    'Thumbnail text too small. Corrections needed.\n' + action({ item: ITEM, stage: 7, action: 'request_changes', score: 82, note: 'enlarge thumbnail text' }),
    // 5: re-audit passes, then clearance; also tries Balaji's stage (must be refused)
    'Re-audit passed and cleared.\n' + action([
      { item: ITEM, stage: 7, action: 'approve', score: 92 },
      { item: ITEM, stage: 9, action: 'approve', score: 92 },
      { item: ITEM, stage: 10, action: 'approve' },
    ]),
  ]);

  const claude = scripted('claude', [
    // 1: answers Balaji's kickoff: tries to jump to production and to approve
    //    ChatGPT's stage (both must be refused), then submits research.
    (ctx) => {
      assert.match(ctx.prompt, /RESEARCH NOTES FIXTURE/, 'attachment text must reach Claude');
      return 'TOPIC OPTIONS FROM SCOUT: (1) midday shutdown explained (2) what owners should check.\n@ChatGPT please verify and approve.\n' +
        action([
          { item: ITEM, stage: 6, action: 'submit', note: 'trying to skip ahead' },
          { item: ITEM, stage: 2, action: 'approve', sources: [{ url: 'https://mnre.gov.in/' }] },
          { item: ITEM, stage: 1, action: 'submit', note: 'research and options' },
        ]) + '\n' + task({ agent: 'scout', item: ITEM, instruction: 'collect official notices on midday shutdowns' });
    },
    // 2: receives ChatGPT's instructions and acts on them
    (ctx) => {
      assert.match(ctx.prompt, /follow the brief: open on Murugan Anna at noon/, 'Claude must receive ChatGPT\'s production instructions');
      assert.match(ctx.prompt, /approved brief: Hook: Murugan Anna/, 'approved brief must be in Claude\'s production status');
      return 'Following the approved brief. Script and storyboard ready for review @ChatGPT.\n' +
        action({ item: ITEM, stage: 4, action: 'submit' }) + '\n' +
        task({ agent: 'james', item: ITEM, instruction: 'storyboard per approved brief' });
    },
    // 3: production, now allowed
    'Video and cover produced.\n' + action({ item: ITEM, stage: 6, action: 'submit' }),
    // 4: corrections
    'Thumbnail text enlarged.\n' + action({ item: ITEM, stage: 8, action: 'submit' }),
  ]);

  const { bridge, db } = makeBridge({ chatgpt, claude, config: { maxHops: 3 } });

  wf.createItem(db, { id: ITEM, title: 'Murugan Anna - midday solar shutdown reel' });
  const att = bridge.saveAttachment({ name: 'scout-notes.txt', mime: 'text/plain', text: 'RESEARCH NOTES FIXTURE (test data, not research)' });
  const link = bridge.saveAttachment({ name: 'TNPDCL', url: 'https://www.tnpdcl.org/' });

  // --- Test 1: one message from Balaji reaches both assistants
  const { message: kickoff } = bridge.postFromBalaji({
    uid: 'balaji:kickoff', content: 'Start the Murugan Anna midday solar shutdown reel.', attachments: [att.id, link.id],
  });
  await bridge.idle();
  assert.equal(chatgpt.calls[0].lastMessage.uid, kickoff.uid);
  assert.equal(claude.calls[0].lastMessage.uid, kickoff.uid);
  // Test 6: both received the attachment text and the link
  for (const a of [chatgpt, claude]) {
    assert.match(a.calls[0].prompt, /RESEARCH NOTES FIXTURE/);
    assert.match(a.calls[0].prompt, /https:\/\/www\.tnpdcl\.org\//);
  }

  const msgs = bridge.listMessages();
  const bySender = (s) => msgs.filter(m => m.sender === s);
  // Test 4: replies of both are in the one shared thread, in order
  assert.equal(bySender('chatgpt').length, 2);
  assert.equal(bySender('claude').length, 2);
  assert.deepEqual(msgs.map(m => m.id), [...msgs.map(m => m.id)].sort((a, b) => a - b));

  // Test 5: production refused before approvals; Claude cannot approve ChatGPT's stage
  const refused = wf.approvalsFor(db, ITEM).filter(a => !a.accepted);
  assert.ok(refused.some(a => a.stage === 6 && /stage 6 cannot be actioned|production blocked/.test(a.reason)), 'early production must be refused');
  assert.ok(refused.some(a => a.stage === 2 && a.actor === 'claude' && /belongs to chatgpt/.test(a.reason)), 'Claude self-approval must be refused');
  assert.equal(wf.productionAllowed(db, ITEM).ok, false, 'script not yet approved');

  // Test 8: chain stopped at the hop limit (Claude's 2nd reply mentioned @ChatGPT)
  assert.equal(chatgpt.calls.length, 2, 'ChatGPT must not be called a 3rd time by the AI chain');
  assert.ok(msgs.some(m => m.sender === 'system' && /AI-to-AI limit reached/.test(m.content)));
  assert.equal(wf.getItem(db, ITEM).current_stage, 5);

  // Tasks for Scout and James were recorded
  assert.equal(db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 2);

  // --- Script approval, production, audit, corrections, clearance
  bridge.postFromBalaji({ uid: 'balaji:review-script', content: 'ChatGPT, review the script.', targets: ['chatgpt'] });
  await bridge.idle();
  assert.equal(wf.productionAllowed(db, ITEM).ok, true);

  bridge.postFromBalaji({ uid: 'balaji:produce', content: 'Claude, produce the video.', targets: ['claude'] });
  await bridge.idle();
  assert.equal(wf.getItem(db, ITEM).current_stage, 7);

  bridge.postFromBalaji({ uid: 'balaji:audit', content: 'ChatGPT, audit video and cover.', targets: ['chatgpt'] });
  await bridge.idle();
  assert.equal(wf.getItem(db, ITEM).current_stage, 8);

  bridge.postFromBalaji({ uid: 'balaji:fix', content: 'Claude, apply the corrections.', targets: ['claude'] });
  await bridge.idle();
  assert.equal(wf.getItem(db, ITEM).current_stage, 7);

  bridge.postFromBalaji({ uid: 'balaji:reaudit', content: 'ChatGPT, re-audit.', targets: ['chatgpt'] });
  await bridge.idle();
  const item = wf.getItem(db, ITEM);
  assert.equal(item.current_stage, 10, 'cleared by ChatGPT, waiting for Balaji');
  assert.equal(item.status, 'active', 'ChatGPT must not be able to authorise publishing');
  assert.ok(wf.approvalsFor(db, ITEM).some(a => a.stage === 10 && a.actor === 'chatgpt' && !a.accepted));

  // Stage 10: only Balaji
  const res = bridge.balajiAction({ item: ITEM, stage: 10, action: 'approve', note: 'publish Saturday' });
  assert.equal(res.ok, true);
  assert.equal(wf.getItem(db, ITEM).status, 'authorised');

  // Full approval record: every accepted step in order
  const accepted = wf.approvalsFor(db, ITEM).filter(a => a.accepted).map(a => `${a.stage}:${a.action}:${a.actor}`);
  assert.deepEqual(accepted, [
    '1:submit:claude', '2:approve:chatgpt', '3:approve:chatgpt', '4:submit:claude', '5:approve:chatgpt',
    '6:submit:claude', '7:request_changes:chatgpt', '8:submit:claude', '8:skipped:system', '7:approve:chatgpt',
    '9:approve:chatgpt', '10:approve:balaji',
  ]);
});
