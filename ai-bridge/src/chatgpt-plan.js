'use strict';
// Sign in with ChatGPT: lets this personal, locally run app use Balaji's
// ChatGPT plan allowance through OpenAI's official subscription-sharing flow
// (OAuth with PKCE, loopback callback on 127.0.0.1, scope
// chatgpt.tokens.use.direct). No API key, no browser-cookie scraping: the
// tokens come only from the OAuth flow Balaji approves in his browser.
// Docs: developers.openai.com/siwc/token-sharing-open-source/*
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
const OIDC_CONFIG_URL = 'https://auth.openai.com/.well-known/openid-configuration';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const SHARING_SCOPE = 'chatgpt.tokens.use.direct';
const AGENT_NAME = 'aps-ai-bridge';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = (n = 32) => b64url(crypto.randomBytes(n));
const pkce = () => { const verifier = randomToken(48); return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) }; };

// ---- secret protection -----------------------------------------------------
// On Windows the tokens are encrypted with DPAPI (only Balaji's Windows account
// on this PC can decrypt them), the same way setup-keys.ps1 stores API keys.
function protector(mode) {
  if (mode === 'plain') return { protect: (s) => 'plain:' + Buffer.from(s).toString('base64'), unprotect: (s) => Buffer.from(s.slice(6), 'base64').toString() };
  const ps = (script, input) => {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`DPAPI ${r.stderr || r.error?.message || 'failed'}`.trim());
    return r.stdout.trim();
  };
  return {
    protect: (s) => 'dpapi:' + ps('$t=[Console]::In.ReadToEnd(); ConvertFrom-SecureString (ConvertTo-SecureString $t -AsPlainText -Force)', s),
    unprotect: (s) => ps('$e=[Console]::In.ReadToEnd().Trim(); $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR((ConvertTo-SecureString $e)); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }', s.slice(6)),
  };
}

// ---- credential store ------------------------------------------------------
class PlanStore {
  constructor({ dir, mode = process.platform === 'win32' ? 'dpapi' : 'plain', fetchImpl } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'chatgpt-plan.json');
    this.crypt = protector(mode);
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.cache = null;
    this.refreshing = null;
  }
  exists() { return fs.existsSync(this.file); }
  hostId() {
    fs.mkdirSync(this.dir, { recursive: true });
    const f = path.join(this.dir, 'host-id.txt');
    if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomUUID(), { mode: 0o600 });
    return fs.readFileSync(f, 'utf8').trim();
  }
  read() {
    if (!this.exists()) return null;
    return JSON.parse(fs.readFileSync(this.file, 'utf8'));
  }
  // record: { client_id, sub, email, scopes, expires_at, access_token, refresh_token, model }
  save(rec) {
    fs.mkdirSync(this.dir, { recursive: true });
    const out = { ...rec, access_token: this.crypt.protect(rec.access_token), refresh_token: rec.refresh_token ? this.crypt.protect(rec.refresh_token) : null, saved: new Date().toISOString() };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.cache = { ...rec };
  }
  load() {
    if (this.cache) return this.cache;
    const r = this.read();
    if (!r) return null;
    this.cache = { ...r, access_token: this.crypt.unprotect(r.access_token), refresh_token: r.refresh_token ? this.crypt.unprotect(r.refresh_token) : null };
    return this.cache;
  }
  setModel(slug) {
    const r = this.read();
    if (!r) throw new Error('not signed in with ChatGPT');
    r.model = slug;
    fs.writeFileSync(this.file, JSON.stringify(r, null, 2), { mode: 0o600 });
    if (this.cache) this.cache.model = slug;
  }
  status() {
    const r = this.read();
    if (!r) return { signedIn: false };
    const scopes = String(r.scopes || '').split(/\s+/);
    return { signedIn: true, sharing: scopes.includes(SHARING_SCOPE), email: r.email || null, model: r.model || null, clientId: r.client_id, expiresAt: r.expires_at };
  }
  // Fresh access token, refreshing near expiry (serialised: refresh tokens rotate).
  async accessToken({ force = false } = {}) {
    const rec = this.load();
    if (!rec) throw Object.assign(new Error('not signed in with ChatGPT'), { code: 'not_signed_in' });
    if (!force && rec.expires_at && Date.now() < rec.expires_at - 120000) return rec.access_token;
    if (!this.refreshing) this.refreshing = this.refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  async refresh() {
    const rec = this.load();
    if (!rec?.refresh_token) throw Object.assign(new Error('no refresh token; sign in with ChatGPT again'), { code: 'refresh_token_missing' });
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: rec.client_id, refresh_token: rec.refresh_token, resource: RESOURCE }).toString(),
      signal: AbortSignal.timeout(30000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      const code = body.error || `http_${res.status}`;
      throw Object.assign(new Error(`ChatGPT token refresh failed (${code}); sign in with ChatGPT again`), { code, terminal: res.status < 500 });
    }
    const next = {
      ...rec,
      access_token: body.access_token,
      refresh_token: body.refresh_token || rec.refresh_token,
      expires_at: Date.now() + Number(body.expires_in || 3600) * 1000,
      scopes: body.scope || rec.scopes,
    };
    this.save(next);
    return next.access_token;
  }
}

// ---- ID token verification -------------------------------------------------
async function verifyIdToken(idToken, { clientId, nonce, fetchImpl = fetch }) {
  const [h, p, s] = String(idToken).split('.');
  if (!h || !p || !s) throw new Error('malformed ID token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  const oidc = await (await fetchImpl(OIDC_CONFIG_URL)).json();
  const jwks = await (await fetchImpl(oidc.jwks_uri)).json();
  const jwk = jwks.keys.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('ID token signing key not found in OpenAI JWKS');
  const alg = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512' }[header.alg];
  if (!alg) throw new Error(`unsupported ID token algorithm ${header.alg}`);
  const ok = crypto.verify(alg, Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('ID token signature invalid');
  if (payload.iss !== oidc.issuer) throw new Error('ID token issuer mismatch');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) throw new Error('ID token audience mismatch');
  if (!payload.exp || payload.exp * 1000 < Date.now() - 60000) throw new Error('ID token expired');
  if (payload.nonce !== nonce) throw new Error('ID token nonce mismatch');
  return payload;
}

function authorizeUrl({ clientId, redirectUri, state, nonce, challenge, hostId, firstTime }) {
  const q = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPE, resource: RESOURCE,
    state, nonce, code_challenge: challenge, code_challenge_method: 'S256', ext_agent_host_id: hostId,
  });
  if (firstTime) q.set('agent_name_hint', AGENT_NAME);
  return `${AUTHORIZE_URL}?${q}`;
}

async function exchangeCode({ clientId, code, verifier, redirectUri, fetchImpl = fetch }) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw Object.assign(new Error(`token exchange failed: ${body.error || res.status} ${body.error_description || ''}`.trim()), { code: body.error });
  return body;
}

// Models the signed-in ChatGPT account can use (slug + display name).
async function listPlanModels(accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(`${RESOURCE}/models`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`model list failed: ${res.status} ${body?.error?.code || body?.error?.message || ''}`.trim());
  const list = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data.map(m => ({ slug: m.id, display_name: m.id, visibility: 'list' })) : [];
  return list.filter(m => !m.visibility || m.visibility === 'list').map(m => ({ slug: m.slug, name: m.display_name || m.slug }));
}

module.exports = { PlanStore, verifyIdToken, authorizeUrl, exchangeCode, listPlanModels, pkce, randomToken, SCOPE, SHARING_SCOPE, RESOURCE, AGENT_NAME };
