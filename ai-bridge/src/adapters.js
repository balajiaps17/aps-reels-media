'use strict';
// One adapter per assistant. Each exposes:
//   configured: boolean            - keys present?
//   label, model
//   async send({system, prompt})   -> { text, model, usage: {input, output} }
// Errors are thrown as AdapterError so the bridge can record them, retry,
// and pause approval stages instead of bypassing them.
const Anthropic = require('@anthropic-ai/sdk');

class AdapterError extends Error {
  constructor(message, { transient = false, status } = {}) {
    super(message);
    this.transient = transient;
    this.status = status;
  }
}

// ---- ChatGPT (OpenAI API) -------------------------------------------------
// Uses the Chat Completions REST endpoint. This is an API conversation, not
// the ChatGPT app: OpenAI offers no API that reads or writes the chats in
// chatgpt.com, so those cannot be synchronised.
function openaiAdapter(env = process.env) {
  const key = env.OPENAI_API_KEY;
  const model = env.APS_OPENAI_MODEL;
  const base = (env.APS_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const maxTokens = Number(env.APS_OPENAI_MAX_TOKENS || 4000);
  return {
    provider: 'chatgpt',
    label: 'ChatGPT (OpenAI API)',
    model: model || '(set APS_OPENAI_MODEL)',
    configured: !!(key && model),
    missing: [!key && 'OPENAI_API_KEY', !model && 'APS_OPENAI_MODEL'].filter(Boolean),
    async send({ system, prompt }) {
      if (!key || !model) throw new AdapterError('ChatGPT is not configured (needs OPENAI_API_KEY and APS_OPENAI_MODEL)');
      let res;
      try {
        res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model,
            max_completion_tokens: maxTokens,
            messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
          }),
          signal: AbortSignal.timeout(Number(env.APS_TIMEOUT_MS || 180000)),
        });
      } catch (e) {
        throw new AdapterError(`cannot reach OpenAI: ${e.message}`, { transient: true });
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = body?.error?.message || res.statusText;
        throw new AdapterError(`OpenAI ${res.status}: ${msg}`, { transient: res.status === 429 || res.status >= 500, status: res.status });
      }
      const choice = body.choices?.[0];
      const text = choice?.message?.content || '';
      if (choice?.message?.refusal) throw new AdapterError(`ChatGPT declined: ${choice.message.refusal}`);
      return {
        text,
        model: body.model || model,
        usage: { input: body.usage?.prompt_tokens || 0, output: body.usage?.completion_tokens || 0 },
      };
    },
  };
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
    async send({ system, prompt }) {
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
      const text = await handler(ctx, this.calls.length);
      return { text, model: 'simulated', usage: { input: Math.ceil((ctx.system.length + ctx.prompt.length) / 4), output: Math.ceil(String(text).length / 4) } };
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

module.exports = { openaiAdapter, anthropicAdapter, mockAdapter, defaultMockHandler, AdapterError };
