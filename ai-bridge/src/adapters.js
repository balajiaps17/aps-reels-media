'use strict';
// One adapter per assistant. Each exposes:
//   configured: boolean            - keys present?
//   label, model
//   async send({system, prompt})   -> { text, model, usage: {input, output} }
// Errors are thrown as AdapterError so the bridge can record them, retry,
// and pause approval stages instead of bypassing them.
const Anthropic = require('@anthropic-ai/sdk');

class AdapterError extends Error {
  constructor(message, { transient = false, status, stop = false } = {}) {
    super(message);
    this.transient = transient;
    this.status = status;
    this.stop = stop; // allowance or eligibility: stop calling until Balaji resumes
  }
}

// ---- ChatGPT (OpenAI API) -------------------------------------------------
// By default ChatGPT uses the Responses API with OpenAI's hosted web_search
// tool, so fact checks rest on pages it actually retrieved, not only model
// memory. The reply carries `retrieved` (URLs from the search results and the
// answer's url_citation annotations) and `searches` (number of searches run);
// the approval gates use them to check cited sources. APS_OPENAI_WEB_SEARCH=0
// switches back to plain Chat Completions (no web access).
// This is an API conversation, not the ChatGPT app: OpenAI offers no API that
// reads or writes the chats in chatgpt.com, so those cannot be synchronised.
function openaiAdapter(env = process.env) {
  const key = env.OPENAI_API_KEY;
  const model = env.APS_OPENAI_MODEL;
  const base = (env.APS_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const maxTokens = Number(env.APS_OPENAI_MAX_TOKENS || 4000);
  const webSearch = env.APS_OPENAI_WEB_SEARCH !== '0';
  const call = async (path, body) => {
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Number(env.APS_TIMEOUT_MS || 180000)),
      });
    } catch (e) {
      throw new AdapterError(`cannot reach OpenAI: ${e.message}`, { transient: true });
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = json?.error?.message || res.statusText;
      throw new AdapterError(`OpenAI ${res.status}: ${msg}`, { transient: res.status === 429 || res.status >= 500, status: res.status });
    }
    return json;
  };
  return {
    provider: 'chatgpt',
    label: webSearch ? 'ChatGPT (OpenAI API + web search)' : 'ChatGPT (OpenAI API)',
    model: model || '(set APS_OPENAI_MODEL)',
    webSearch,
    configured: !!(key && model),
    missing: [!key && 'OPENAI_API_KEY', !model && 'APS_OPENAI_MODEL'].filter(Boolean),
    async send({ system, prompt }) {
      if (!key || !model) throw new AdapterError('ChatGPT is not configured (needs OPENAI_API_KEY and APS_OPENAI_MODEL)');
      if (!webSearch) {
        const body = await call('/chat/completions', {
          model,
          max_completion_tokens: maxTokens,
          messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        });
        const choice = body.choices?.[0];
        if (choice?.message?.refusal) throw new AdapterError(`ChatGPT declined: ${choice.message.refusal}`);
        return {
          text: choice?.message?.content || '',
          model: body.model || model,
          usage: { input: body.usage?.prompt_tokens || 0, output: body.usage?.completion_tokens || 0 },
        };
      }
      const body = await call('/responses', {
        model,
        instructions: system,
        input: prompt,
        max_output_tokens: maxTokens,
        tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'IN', region: 'Tamil Nadu' } }],
        tool_choice: 'auto',
        include: ['web_search_call.action.sources'],
      });
      return parseResponses(body, model);
    },
  };
}

// Responses API output -> { text, model, usage, retrieved, searches }.
function parseResponses(body, model) {
  const out = Array.isArray(body.output) ? body.output : [];
  const texts = [];
  const retrieved = new Map();
  let searches = 0;
  for (const item of out) {
    if (item.type === 'web_search_call') {
      searches++;
      for (const s of item.action?.sources || []) if (s?.url) retrieved.set(s.url, s.title || '');
    }
    if (item.type === 'message') {
      for (const c of item.content || []) {
        if (c.type === 'refusal') throw new AdapterError(`ChatGPT declined: ${c.refusal}`);
        if (c.type !== 'output_text') continue;
        texts.push(c.text || '');
        for (const a of c.annotations || []) if (a.type === 'url_citation' && a.url) retrieved.set(a.url, a.title || retrieved.get(a.url) || '');
      }
    }
  }
  if (body.status === 'incomplete' && !texts.join('').trim()) {
    throw new AdapterError(`ChatGPT reply incomplete (${body.incomplete_details?.reason || 'unknown reason'})`, { transient: true });
  }
  return {
    text: texts.join('\n').trim(),
    model: body.model || model,
    usage: { input: body.usage?.input_tokens || 0, output: body.usage?.output_tokens || 0 },
    retrieved: [...retrieved].map(([url, title]) => ({ url, title })),
    searches,
  };
}

// ---- ChatGPT via Balaji's ChatGPT plan (Sign in with ChatGPT) ------------
// Same Responses API, authenticated with the OAuth access token from the
// official subscription-sharing sign-in, so requests count against the
// ChatGPT plan allowance instead of prepaid API credit. Every request is
// streamed with store:false, as the subscription-sharing docs require.
// When the plan allowance is used up, requests stop (no fallback to any paid
// option) until Balaji resumes them.
const PLAN_STOP = new Set(['subscription_sharing_usage_limit_exceeded']);
const PLAN_NOT_ELIGIBLE = new Set(['subscription_sharing_user_not_eligible', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context', 'subscription_sharing_route_not_supported']);
const PLAN_RETRY = new Set(['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable']);

async function readSSE(res) {
  // Returns the terminal event: { type, response, error }.
  // With hosted tools (web search) the plan stream's response.completed can
  // carry an empty `output`; the items then arrive only as
  // response.output_item.done events, so they are collected and used instead.
  let buf = '';
  let last = null;
  const items = [];
  const handle = (block) => {
    const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let ev; try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === 'response.output_item.done' && ev.item) items.push({ i: Number.isInteger(ev.output_index) ? ev.output_index : items.length, item: ev.item });
    if (['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(ev.type)) last = ev;
  };
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(buf.slice(i).match(/^\r?\n\r?\n/)[0].length + i); }
  }
  if (buf.trim()) handle(buf);
  if (last?.response && !(Array.isArray(last.response.output) && last.response.output.length) && items.length) {
    last.response.output = items.sort((x, y) => x.i - y.i).map(x => x.item);
  }
  return last;
}

function planError(code, message, status) {
  const c = code || '';
  if (PLAN_STOP.has(c)) return new AdapterError(`ChatGPT plan usage limit reached (${c}). Requests to ChatGPT are stopped; check ChatGPT Settings > Usage, then resume the bridge. Nothing was charged.`, { status: 429, stop: true });
  if (PLAN_NOT_ELIGIBLE.has(c)) return new AdapterError(`ChatGPT plan usage is not available for this account or app (${c}): ${message || ''}`.trim(), { status, stop: true });
  if (PLAN_RETRY.has(c) || (status >= 500)) return new AdapterError(`ChatGPT plan temporarily unavailable (${c || status})`, { transient: true, status });
  return new AdapterError(`ChatGPT ${status || ''} ${c} ${message || ''}`.replace(/\s+/g, ' ').trim(), { status });
}

function chatgptPlanAdapter(env = process.env, store) {
  const status = store.status();
  const model = env.APS_CHATGPT_PLAN_MODEL || status.model || env.APS_OPENAI_MODEL;
  const base = (env.APS_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const maxTokens = Number(env.APS_OPENAI_MAX_TOKENS || 4000);
  const fetchImpl = store.fetch;
  const missing = [!status.signedIn && 'Sign in with ChatGPT (npm run chatgpt:signin)', status.signedIn && !status.sharing && 'ChatGPT plan permission (chatgpt.tokens.use.direct)', !model && 'APS_OPENAI_MODEL'].filter(Boolean);
  const adapter = {
    provider: 'chatgpt',
    label: 'ChatGPT (your ChatGPT plan + web search)',
    model: model || '(choose a model)',
    auth: 'chatgpt-plan',
    webSearch: env.APS_OPENAI_WEB_SEARCH !== '0',
    webSearchUnsupported: false,
    stopped: null,
    configured: missing.length === 0,
    missing,
    resume() { this.stopped = null; },
    async post(body, token) {
      let res;
      try {
        res = await fetchImpl(`${base}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Number(env.APS_TIMEOUT_MS || 180000)),
        });
      } catch (e) { throw new AdapterError(`cannot reach OpenAI: ${e.message}`, { transient: true }); }
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        const err = planError(j?.error?.code, j?.error?.message, res.status);
        err.param = j?.error?.param; err.code = j?.error?.code;
        throw err;
      }
      const ev = await readSSE(res);
      if (!ev) throw new AdapterError('ChatGPT stream ended without a final event', { transient: true });
      if (ev.type === 'response.completed') return ev.response;
      const e = ev.response?.error || ev.error || {};
      if (ev.type === 'response.incomplete') {
        const r = ev.response || {};
        if ((r.output || []).some(o => o.type === 'message')) return r;
        throw new AdapterError(`ChatGPT reply incomplete (${r.incomplete_details?.reason || 'unknown'})`, { transient: true });
      }
      const err = planError(e.code, e.message, ev.type === 'error' ? 400 : 0);
      err.param = e.param; err.code = e.code;
      throw err;
    },
    async send({ system, prompt }) {
      if (this.stopped) throw new AdapterError(this.stopped, { stop: true });
      if (!this.configured) throw new AdapterError(`ChatGPT is not connected (needs ${missing.join(', ')})`);
      let token;
      try { token = await store.accessToken(); }
      catch (e) { throw new AdapterError(e.message, { transient: !e.terminal && e.code !== 'not_signed_in' && e.code !== 'refresh_token_missing' }); }
      const body = {
        model, store: false, stream: true, max_output_tokens: maxTokens,
        input: [{ role: 'developer', content: system }, { role: 'user', content: prompt }],
      };
      const search = this.webSearch && !this.webSearchUnsupported;
      if (search) {
        body.tools = [{ type: 'web_search', user_location: { type: 'approximate', country: 'IN', region: 'Tamil Nadu' } }];
        body.tool_choice = 'auto';
        body.include = ['web_search_call.action.sources'];
      }
      let response;
      try {
        response = await this.post(body, token);
      } catch (e) {
        if (e.status === 401 || e.code === 'token_expired') {
          token = await store.accessToken({ force: true });
          response = await this.post(body, token);
        } else if (search && e.code === 'subscription_sharing_unsupported_capability') {
          // Web search is not offered through plan sharing for this account:
          // answer without it, but nothing counts as retrieved, so source
          // gates cannot be passed. Reported in the reply and the status.
          this.webSearchUnsupported = `web search not available through ChatGPT plan sharing (${e.param || 'tools'})`;
          delete body.tools; delete body.tool_choice; delete body.include;
          response = await this.post(body, token);
        } else {
          if (e.stop) this.stopped = e.message;
          throw e;
        }
      }
      const r = parseResponses(response, model);
      if (this.webSearchUnsupported) r.text += `\n\n[Bridge note: ${this.webSearchUnsupported}. This reply used no live web research.]`;
      return r;
    },
  };
  return adapter;
}

// ---- Claude (Anthropic API, official SDK) ---------------------------------
// Also an API conversation, not the claude.ai app (no public API exists for
// claude.ai chats either).
function anthropicAdapter(env = process.env) {
  const key = env.ANTHROPIC_API_KEY;
  const model = env.APS_CLAUDE_MODEL || 'claude-opus-5-5';
  const effort = env.APS_CLAUDE_EFFORT || 'medium';
  const useFallbacks = env.APS_CLAUDE_FALLBACKS !== '0';
  const client = key ? new Anthropic({
    apiKey: key,
    // Explicit, so an unrelated ANTHROPIC_BASE_URL in the shell is not picked up.
    baseURL: env.APS_ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
    timeout: Number(env.APS_TIMEOUT_MS || 180000),
  }) : null;
  return {
    provider: 'claude',
    label: 'Claude (Anthropic API)',
    model,
    configured: !!key,
    missing: key ? [] : ['ANTHROPIC_API_KEY'],
    stopped: null,
    resume() { this.stopped = null; },
    async send({ system, prompt }) {
      if (this.stopped) throw new AdapterError(this.stopped, { stop: true });
      if (!client) throw new AdapterError('Claude is not configured (needs ANTHROPIC_API_KEY)');
      const params = {
        model,
        max_tokens: Number(env.APS_CLAUDE_MAX_TOKENS || 16000),
        system,
        output_config: { effort },
        messages: [{ role: 'user', content: prompt }],
      };
      let msg;
      try {
        // Server-side refusal fallback: if the model declines, the API reruns
        // the request on a fallback model inside the same call.
        msg = useFallbacks
          ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
          : await client.messages.create(params);
      } catch (e) {
        if (e instanceof Anthropic.AuthenticationError) throw new AdapterError('Anthropic rejected the API key', { status: 401 });
        if (e instanceof Anthropic.RateLimitError) throw new AdapterError('Anthropic rate limit', { transient: true, status: 429 });
        if (e instanceof Anthropic.BadRequestError && /credit balance is too low|billing/i.test(e.message)) {
          this.stopped = `Anthropic API credits used up (${e.message}). Requests to Claude are stopped; nothing more will be charged. Check console billing, then resume the bridge.`;
          throw new AdapterError(this.stopped, { status: 400, stop: true });
        }
        if (e instanceof Anthropic.BadRequestError) throw new AdapterError(`Anthropic bad request: ${e.message}`, { status: 400 });
        if (e instanceof Anthropic.APIConnectionError) throw new AdapterError(`cannot reach Anthropic: ${e.message}`, { transient: true });
        if (e instanceof Anthropic.APIError) throw new AdapterError(`Anthropic ${e.status}: ${e.message}`, { transient: (e.status || 0) >= 500, status: e.status });
        throw new AdapterError(String(e?.message || e), { transient: true });
      }
      if (msg.stop_reason === 'refusal') {
        throw new AdapterError(`Claude declined (${msg.stop_details?.category || 'no category'})`);
      }
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
      return {
        text,
        model: msg.model,
        usage: { input: msg.usage?.input_tokens || 0, output: msg.usage?.output_tokens || 0 },
      };
    },
  };
}

// ---- Simulated adapter (tests and demo only) ------------------------------
// Never used unless APS_MOCK=1 or a test injects it. Every reply it produces
// is labelled SIMULATED in the UI and in the stored message.
function mockAdapter(provider, handler) {
  return {
    provider,
    label: `${provider === 'chatgpt' ? 'ChatGPT' : 'Claude'} (SIMULATED)`,
    model: 'simulated',
    configured: true,
    simulated: true,
    missing: [],
    calls: [],
    async send(ctx) {
      this.calls.push(ctx);
      const r = await handler(ctx, this.calls.length);
      const text = r && typeof r === 'object' ? r.text : r;
      const extra = r && typeof r === 'object' ? { retrieved: r.retrieved, searches: r.searches } : {};
      return { text, model: 'simulated', usage: { input: Math.ceil((ctx.system.length + ctx.prompt.length) / 4), output: Math.ceil(String(text).length / 4) }, ...extra };
    },
  };
}

function defaultMockHandler(provider) {
  return async (ctx) => {
    const last = ctx.lastMessage;
    return `[SIMULATED ${provider === 'chatgpt' ? 'ChatGPT' : 'Claude'} reply - no real model was called]\n` +
      `Received message #${last.id} from ${last.sender}. No research, facts or approvals are given in simulated mode.`;
  };
}

module.exports = { openaiAdapter, chatgptPlanAdapter, anthropicAdapter, mockAdapter, defaultMockHandler, AdapterError, parseResponses, readSSE };
