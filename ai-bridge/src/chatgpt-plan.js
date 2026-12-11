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
const AGENT_NAME = 'APS AI Bridge';
const DYNAMIC_CLIENT = 'dynamic_agent_client';
// ext_agent_host_id must be a stable, per-host `urn:uuid:<v4 uuid>` (the
// official runtime's format). A bare UUID is rejected by OpenAI with
// invalid_authorize_request / param ext_agent_host_id.
const HOST_ID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REDIRECT_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/auth\/callback$/;

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = (n = 32) => b64url(crypto.randomBytes(n));
const pkce = () => { const verifier = randomToken(32); return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) }; };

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
  // Stable identifier for this PC's installation (not an account or secret).
  // Created once as urn:uuid:<v4>; an older bare-UUID file is upgraded in place
  // so the same host keeps the same identity.
  hostId() {
    fs.mkdirSync(this.dir, { recursive: true });
    const f = path.join(this.dir, 'chatgpt-host.json');
    if (fs.existsSync(f)) {
      const v = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!v || v.version !== 1 || !HOST_ID_RE.test(v.id)) throw new Error(`saved host identity in ${f} is invalid; restore it or delete it to create a new one`);
      return v.id;
    }
    const old = path.join(this.dir, 'host-id.txt');
    let uuid = fs.existsSync(old) ? fs.readFileSync(old, 'utf8').trim().toLowerCase() : '';
    if (!HOST_ID_RE.test(`urn:uuid:${uuid}`)) uuid = crypto.randomUUID();
    const id = `urn:uuid:${uuid}`;
    fs.writeFileSync(f, JSON.stringify({ version: 1, id }, null, 2), { mode: 0o600 });
    if (fs.existsSync(old)) fs.unlinkSync(old);
    return id;
  }
  read() {
    if (!this.exists()) return null;
    return JSON.parse(fs.readFileSync(this.file, 'utf8'));
  }
  // record: { client_id, sub, email, scopes, expires_at, access_token, refresh_token, model }
  save(rec) {
    fs.mkdirSync(this.dir, { recursive: true });
    const out = { ...rec, access_token: rec.access_token ? this.crypt.protect(rec.access_token) : null, refresh_token: rec.refresh_token ? this.crypt.protect(rec.refresh_token) : null, saved: new Date().toISOString() };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.cache = { ...rec };
  }
  load() {
    if (this.cache) return this.cache;
    const r = this.read();
    if (!r) return null;
    this.cache = { ...r, access_token: r.access_token ? this.crypt.unprotect(r.access_token) : null, refresh_token: r.refresh_token ? this.crypt.unprotect(r.refresh_token) : null };
    return this.cache;
  }
  // Keep the issued client_id before the code exchange, so a failed or
  // expired code does not register the app again on the next attempt.
  saveRegistration(clientId) {
    const prev = this.read();
    if (prev?.client_id === clientId) return;
    this.save({ client_id: clientId, sub: null, email: null, scopes: '', access_token: null, refresh_token: null, expires_at: 0, model: prev?.model || null });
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
    if (!r || !r.access_token) return { signedIn: false, clientId: r?.client_id || null };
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
  if (payload.azp !== undefined ? payload.azp !== clientId : aud.length > 1) throw new Error('ID token authorized party mismatch');
  if (!payload.exp || payload.exp * 1000 < Date.now() - 5000) throw new Error('ID token expired');
  if (!payload.iat || typeof payload.sub !== 'string' || !payload.sub) throw new Error('ID token missing iat/sub');
  if (payload.nonce !== nonce) throw new Error('ID token nonce mismatch');
  return payload;
}

// First sign-in: client_id=dynamic_agent_client + agent_name_hint (dynamic
// registration). Later sign-ins: the issued client_id (+ login_hint).
function authorizeUrl({ clientId, redirectUri, state, nonce, challenge, hostId, loginHint }) {
  const first = !clientId || clientId === DYNAMIC_CLIENT;
  if (!HOST_ID_RE.test(String(hostId))) throw new Error(`ext_agent_host_id must be urn:uuid:<v4 uuid>, got ${hostId}`);
  if (!REDIRECT_RE.test(String(redirectUri))) throw new Error(`redirect_uri must be http://127.0.0.1:<port>/auth/callback, got ${redirectUri}`);
  if (!state || !nonce || !challenge || state === nonce) throw new Error('fresh state, nonce and PKCE challenge are required');
  const q = new URLSearchParams({
    client_id: first ? DYNAMIC_CLIENT : clientId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPE, resource: RESOURCE,
    state, nonce, code_challenge_method: 'S256', code_challenge: challenge, ext_agent_host_id: hostId,
  });
  if (first) q.set('agent_name_hint', AGENT_NAME);
  else if (loginHint) q.set('login_hint', loginHint);
  return `${AUTHORIZE_URL}?${q}`;
}

// Checks the loopback callback. Returns { code, clientId } or throws.
// The issued client_id comes back on the callback; on a first registration it
// must be present, on a later sign-in it must match the saved one.
function parseCallback(url, { state, savedClientId }) {
  const u = new URL(url);
  const one = (k) => { const all = u.searchParams.getAll(k); if (all.length > 1) throw new Error(`duplicate ${k} in callback`); return all[0] ?? null; };
  const got = Buffer.from(one('state') || ''), want = Buffer.from(state);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw Object.assign(new Error('state mismatch'), { code: 'state_mismatch' });
  if (one('error')) throw Object.assign(new Error(`sign-in not completed: ${one('error')} ${one('error_description') || ''}`.trim()), { code: one('error') });
  const code = one('code');
  if (!code) throw new Error('callback has no authorization code');
  const issued = one('client_id');
  if (savedClientId && savedClientId !== DYNAMIC_CLIENT) {
    if (issued && issued !== savedClientId) throw new Error('callback client_id does not match the saved registration');
    return { code, clientId: savedClientId };
  }
  if (!issued || issued === DYNAMIC_CLIENT) throw new Error('registration incomplete: OpenAI did not return an issued client_id');
  return { code, clientId: issued };
}

function checkTokenResponse(body) {
  if (typeof body.scope !== 'string') throw new Error('token response did not confirm the granted scopes');
  if (typeof body.access_token !== 'string' || !body.access_token) throw new Error('token response has no access token');
  if (String(body.token_type).toLowerCase() !== 'bearer') throw new Error('token response type is not bearer');
  if (!(Number(body.expires_in) > 0)) throw new Error('token response has no expiry');
  if (body.scope.split(/\s+/).includes('offline_access') && !body.refresh_token) throw new Error('token response has no refresh token');
  return body;
}

async function exchangeCode({ clientId, code, verifier, redirectUri, fetchImpl = fetch }) {
  if (!clientId || clientId === DYNAMIC_CLIENT) throw new Error('token exchange needs the issued client_id, never dynamic_agent_client');
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { const err = body.error?.code || body.error; throw Object.assign(new Error(`token exchange failed: ${err || res.status} ${body.error_description || body.error?.message || ''}`.trim()), { code: err }); }
  return checkTokenResponse(body);
}

// Models the signed-in ChatGPT account can use (slug + display name).
async function listPlanModels(accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(`${RESOURCE}/models`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`model list failed: ${res.status} ${body?.error?.code || body?.error?.message || ''}`.trim());
  const list = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data.map(m => ({ slug: m.id, display_name: m.id, visibility: 'list' })) : [];
  return list.filter(m => !m.visibility || m.visibility === 'list').map(m => ({ slug: m.slug, name: m.display_name || m.slug }));
}

module.exports = { PlanStore, verifyIdToken, authorizeUrl, parseCallback, checkTokenResponse, exchangeCode, listPlanModels, pkce, randomToken, SCOPE, SHARING_SCOPE, RESOURCE, AGENT_NAME, DYNAMIC_CLIENT, HOST_ID_RE, AUTHORIZE_URL };
