'use strict';
// ChatGPT plan (Sign in with ChatGPT) adapter: streaming, web search sources,
// allowance exhaustion stopping requests, unsupported web search, token
// refresh. A fake fetch stands in for OpenAI; no real call is made.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PlanStore } = require('../src/chatgpt-plan');
const { chatgptPlanAdapter } = require('../src/adapters');
const { tmpDir } = require('./helpers');

const sse = (events) => {
  const text = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return { ok: true, status: 200, body: (async function* () { for (let i = 0; i < text.length; i += 37) yield new TextEncoder().encode(text.slice(i, i + 37)); })() };
};
const COMPLETED = {
  type: 'response.completed',
  response: { model: 'plan-model', status: 'completed', usage: { input_tokens: 50, output_tokens: 9 }, output: [
    { type: 'web_search_call', action: { type: 'search', sources: [{ url: 'https://www.tnerc.gov.in/tariff' }] } },
    { type: 'message', content: [{ type: 'output_text', text: 'Verified.', annotations: [{ type: 'url_citation', url: 'https://www.tnerc.gov.in/tariff', title: 'TNERC' }] }] },
  ] },
};

function setup(fetchImpl, rec = {}) {
  const store = new PlanStore({ dir: path.join(tmpDir(), 'secrets'), mode: 'plain', fetchImpl });
  store.save({ client_id: 'oaiapp_test', sub: 'u1', email: 'b@example.com', scopes: 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
    access_token: 'AT1', refresh_token: 'RT1', expires_at: Date.now() + 3600e3, model: 'plan-model', ...rec });
  store.cache = null;
  return { store, adapter: chatgptPlanAdapter({}, store) };
}

test('plan adapter streams a Responses reply with web search sources, store:false', async () => {
  const calls = [];
  const { adapter } = setup(async (url, init) => { calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization }); return sse([{ type: 'response.created' }, COMPLETED]); });
  assert.equal(adapter.configured, true);
  const r = await adapter.send({ system: 'sys', prompt: 'p' });
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(calls[0].auth, 'Bearer AT1');
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.stream, true);
  assert.equal(calls[0].body.tools[0].type, 'web_search');
  assert.equal(r.text, 'Verified.');
  assert.equal(r.searches, 1);
  assert.deepEqual(r.retrieved.map(x => x.url), ['https://www.tnerc.gov.in/tariff']);
  assert.deepEqual(r.usage, { input: 50, output: 9 });
});

test('plan usage limit stops further ChatGPT requests (no more network calls)', async () => {
  let n = 0;
  const { adapter } = setup(async () => { n++; return sse([{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } }]); });
  await assert.rejects(adapter.send({ system: 's', prompt: 'p' }), /usage limit reached/);
  await assert.rejects(adapter.send({ system: 's', prompt: 'p' }), /usage limit reached/);
  assert.equal(n, 1, 'the second request must not reach OpenAI');
  adapter.resume();
  await assert.rejects(adapter.send({ system: 's', prompt: 'p' }), /usage limit reached/);
  assert.equal(n, 2);
});

test('not-eligible plan stops requests with a clear reason', async () => {
  const { adapter } = setup(async () => ({ ok: false, status: 403, json: async () => ({ error: { code: 'subscription_sharing_user_not_eligible', message: 'Plus or Pro required' } }) }));
  await assert.rejects(adapter.send({ system: 's', prompt: 'p' }), /not available for this account or app.*user_not_eligible/);
  assert.match(adapter.stopped, /not_eligible/);
});

test('web search unsupported through plan sharing: answers without it and retrieves nothing', async () => {
  const bodies = [];
  const { adapter } = setup(async (url, init) => {
    const b = JSON.parse(init.body); bodies.push(b);
    if (b.tools) return { ok: false, status: 400, json: async () => ({ error: { code: 'subscription_sharing_unsupported_capability', param: 'tools' } }) };
    return sse([{ type: 'response.completed', response: { model: 'plan-model', usage: {}, output: [{ type: 'message', content: [{ type: 'output_text', text: 'No search.', annotations: [] }] }] } }]);
  });
  const r = await adapter.send({ system: 's', prompt: 'p' });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].tools, undefined);
  assert.deepEqual(r.retrieved, []);
  assert.match(r.text, /used no live web research/);
  assert.match(adapter.webSearchUnsupported, /web search not available/);
});

test('expired access token is refreshed with the rotating refresh token', async () => {
  const seen = [];
  const { adapter, store } = setup(async (url, init) => {
    if (url.includes('/oauth/token')) {
      seen.push(Object.fromEntries(new URLSearchParams(init.body)));
      return { ok: true, status: 200, json: async () => ({ access_token: 'AT2', refresh_token: 'RT2', expires_in: 3600 }) };
    }
    seen.push(init.headers.authorization);
    return sse([COMPLETED]);
  }, { expires_at: Date.now() - 1000 });
  await adapter.send({ system: 's', prompt: 'p' });
  assert.equal(seen[0].grant_type, 'refresh_token');
  assert.equal(seen[0].client_id, 'oaiapp_test');
  assert.equal(seen[0].refresh_token, 'RT1');
  assert.equal(seen[0].resource, 'https://api.openai.com/v1');
  assert.equal(seen[1], 'Bearer AT2');
  store.cache = null;
  assert.equal(store.load().refresh_token, 'RT2', 'rotated refresh token must be saved');
});

test('not signed in: ChatGPT is shown as not connected, nothing is called', async () => {
  const store = new PlanStore({ dir: path.join(tmpDir(), 'secrets'), mode: 'plain', fetchImpl: async () => { throw new Error('must not call'); } });
  const a = chatgptPlanAdapter({}, store);
  assert.equal(a.configured, false);
  assert.match(a.missing.join(' '), /Sign in with ChatGPT/);
});

test('web search stream with an empty completed.output uses the streamed output items', async () => {
  const items = COMPLETED.response.output;
  const { adapter } = setup(async () => sse([
    { type: 'response.output_item.done', output_index: 1, item: items[1] },
    { type: 'response.output_item.done', output_index: 0, item: items[0] },
    { type: 'response.completed', response: { ...COMPLETED.response, output: [] } },
  ]));
  const r = await adapter.send({ system: 's', prompt: 'p' });
  assert.equal(r.text, 'Verified.');
  assert.equal(r.searches, 1);
  assert.deepEqual(r.retrieved.map(x => x.url), ['https://www.tnerc.gov.in/tariff']);
});
