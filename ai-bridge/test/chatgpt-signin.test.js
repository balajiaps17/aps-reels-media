'use strict';
// Sign in with ChatGPT: authorization URL, host identity, callback checks,
// token response and ID token validation. No network: fake fetch and a local
// RSA key stand in for OpenAI.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../src/chatgpt-plan');
const { tmpDir } = require('./helpers');

const REDIRECT = 'http://127.0.0.1:1455/auth/callback';
const newStore = (dir) => new P.PlanStore({ dir, mode: 'plain', fetchImpl: async () => { throw new Error('no network'); } });

test('host id is a persistent urn:uuid v4, stable across restarts', () => {
  const dir = path.join(tmpDir(), 'secrets');
  const a = newStore(dir).hostId();
  assert.match(a, P.HOST_ID_RE);
  assert.equal(newStore(dir).hostId(), a);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'chatgpt-host.json'), 'utf8')).id, a);
});

test('an older bare-UUID host id is upgraded to urn:uuid, keeping the same UUID', () => {
  const dir = path.join(tmpDir(), 'secrets');
  fs.mkdirSync(dir, { recursive: true });
  const uuid = crypto.randomUUID();
  fs.writeFileSync(path.join(dir, 'host-id.txt'), uuid.toUpperCase() + '\r\n');
  assert.equal(newStore(dir).hostId(), `urn:uuid:${uuid}`);
  assert.equal(fs.existsSync(path.join(dir, 'host-id.txt')), false);
});

test('a corrupted host identity is refused, not silently replaced', () => {
  const dir = path.join(tmpDir(), 'secrets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'chatgpt-host.json'), JSON.stringify({ version: 1, id: 'not-a-urn' }));
  assert.throws(() => newStore(dir).hostId(), /host identity .* invalid/);
});

test('first sign-in URL: dynamic registration with every required parameter', () => {
  const { verifier, challenge } = P.pkce();
  const hostId = `urn:uuid:${crypto.randomUUID()}`;
  const state = P.randomToken(32), nonce = P.randomToken(32);
  const u = new URL(P.authorizeUrl({ clientId: null, redirectUri: REDIRECT, state, nonce, challenge, hostId }));
  assert.equal(u.origin + u.pathname, 'https://auth.openai.com/api/accounts/authorize');
  const q = Object.fromEntries(u.searchParams);
  assert.deepEqual(q, {
    client_id: 'dynamic_agent_client', response_type: 'code', redirect_uri: REDIRECT,
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    resource: 'https://api.openai.com/v1', state, nonce, code_challenge_method: 'S256', code_challenge: challenge,
    ext_agent_host_id: hostId, agent_name_hint: 'APS AI Bridge',
  });
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  assert.doesNotMatch(challenge, /[=+/]/);
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.match(u.href, /ext_agent_host_id=urn%3Auuid%3A/);
});

test('returning sign-in URL: issued client id, login hint, no agent_name_hint', () => {
  const { challenge } = P.pkce();
  const u = new URL(P.authorizeUrl({ clientId: 'oaiapp_123', redirectUri: 'http://127.0.0.1:1457/auth/callback', state: 's1', nonce: 'n1', challenge, hostId: `urn:uuid:${crypto.randomUUID()}`, loginHint: 'b@example.com' }));
  assert.equal(u.searchParams.get('client_id'), 'oaiapp_123');
  assert.equal(u.searchParams.get('login_hint'), 'b@example.com');
  assert.equal(u.searchParams.has('agent_name_hint'), false);
});

test('authorization URL refuses a bare UUID host id and non-loopback callbacks', () => {
  const base = { clientId: null, state: 's', nonce: 'n', challenge: 'c', hostId: `urn:uuid:${crypto.randomUUID()}`, redirectUri: REDIRECT };
  assert.throws(() => P.authorizeUrl({ ...base, hostId: crypto.randomUUID() }), /urn:uuid/);
  assert.throws(() => P.authorizeUrl({ ...base, redirectUri: 'http://localhost:1455/auth/callback' }), /127\.0\.0\.1/);
  assert.throws(() => P.authorizeUrl({ ...base, redirectUri: 'http://127.0.0.1:1455/callback' }), /auth\/callback/);
  assert.throws(() => P.authorizeUrl({ ...base, nonce: 's' }), /fresh state/);
});

test('callback: state, error, issued client id and duplicates are checked', () => {
  const cb = (qs, opts) => P.parseCallback(`${REDIRECT}?${qs}`, { state: 'S', ...opts });
  assert.throws(() => cb('state=X&code=c&client_id=oaiapp_1'), /state mismatch/);
  assert.throws(() => cb('state=S&error=access_denied'), /access_denied/);
  assert.throws(() => cb('state=S&code=c'), /registration incomplete/);
  assert.throws(() => cb('state=S&code=c&client_id=dynamic_agent_client'), /registration incomplete/);
  assert.throws(() => cb('state=S&code=c&code=d&client_id=oaiapp_1'), /duplicate code/);
  assert.deepEqual(cb('state=S&code=c&client_id=oaiapp_1'), { code: 'c', clientId: 'oaiapp_1' });
  assert.deepEqual(cb('state=S&code=c', { savedClientId: 'oaiapp_1' }), { code: 'c', clientId: 'oaiapp_1' });
  assert.throws(() => cb('state=S&code=c&client_id=oaiapp_2', { savedClientId: 'oaiapp_1' }), /does not match/);
});

test('token exchange uses the issued client id and checks the token response', async () => {
  await assert.rejects(P.exchangeCode({ clientId: 'dynamic_agent_client', code: 'c', verifier: 'v', redirectUri: REDIRECT }), /never dynamic_agent_client/);
  let sent;
  const ok = { access_token: 'AT', refresh_token: 'RT', token_type: 'Bearer', expires_in: 3600, scope: 'openid offline_access chatgpt.tokens.use.direct', id_token: 'x' };
  const r = await P.exchangeCode({ clientId: 'oaiapp_1', code: 'c', verifier: 'v', redirectUri: REDIRECT, fetchImpl: async (url, init) => { sent = { url, body: Object.fromEntries(new URLSearchParams(init.body)) }; return { ok: true, json: async () => ok }; } });
  assert.equal(r.access_token, 'AT');
  assert.equal(sent.url, 'https://auth.openai.com/api/accounts/oauth/token');
  assert.deepEqual(sent.body, { grant_type: 'authorization_code', client_id: 'oaiapp_1', code: 'c', code_verifier: 'v', redirect_uri: REDIRECT, resource: 'https://api.openai.com/v1' });
  assert.throws(() => P.checkTokenResponse({ ...ok, scope: undefined }), /granted scopes/);
  assert.throws(() => P.checkTokenResponse({ ...ok, refresh_token: undefined }), /refresh token/);
});

test('ID token: signature, issuer, audience, nonce and expiry are verified', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const fetchImpl = async (url) => ({ json: async () => (url.includes('openid-configuration') ? { issuer: 'https://auth.openai.com', jwks_uri: 'https://auth.openai.com/jwks' } : { keys: [jwk] }) });
  const now = Math.floor(Date.now() / 1000);
  const sign = (claims, key = privateKey) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${h}.${p}.${crypto.sign('sha256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
  };
  const good = { iss: 'https://auth.openai.com', aud: 'oaiapp_1', sub: 'user-1', iat: now, exp: now + 600, nonce: 'N', email: 'b@example.com' };
  assert.equal((await P.verifyIdToken(sign(good), { clientId: 'oaiapp_1', nonce: 'N', fetchImpl })).sub, 'user-1');
  await assert.rejects(P.verifyIdToken(sign({ ...good, nonce: 'X' }), { clientId: 'oaiapp_1', nonce: 'N', fetchImpl }), /nonce/);
  await assert.rejects(P.verifyIdToken(sign({ ...good, aud: 'other' }), { clientId: 'oaiapp_1', nonce: 'N', fetchImpl }), /audience/);
  await assert.rejects(P.verifyIdToken(sign({ ...good, iss: 'https://evil.example' }), { clientId: 'oaiapp_1', nonce: 'N', fetchImpl }), /issuer/);
  await assert.rejects(P.verifyIdToken(sign({ ...good, exp: now - 60 }), { clientId: 'oaiapp_1', nonce: 'N', fetchImpl }), /expired/);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(P.verifyIdToken(sign(good, other), { clientId: 'oaiapp_1', nonce: 'N', fetchImpl }), /signature/);
});

test('a saved registration without tokens is not treated as signed in', () => {
  const store = newStore(path.join(tmpDir(), 'secrets'));
  store.saveRegistration('oaiapp_9');
  store.cache = null;
  assert.deepEqual(store.status(), { signedIn: false, clientId: 'oaiapp_9' });
});
