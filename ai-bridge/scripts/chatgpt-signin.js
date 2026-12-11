'use strict';
// Sign in with ChatGPT so the bridge can use Balaji's ChatGPT plan allowance.
// Opens the official OpenAI sign-in page in the browser; Balaji signs in and
// approves "use your ChatGPT plan" himself. This script never sees his
// password; it receives an authorization code on 127.0.0.1 and exchanges it
// (PKCE) for tokens, which are stored encrypted (DPAPI on Windows).
//   npm run chatgpt:signin            sign in (or reconnect)
//   npm run chatgpt:signin -- --model <slug>   also choose the model
//   npm run chatgpt:signin -- --status        show the saved connection
//   npm run chatgpt:signin -- --set-model <slug>   change the model without signing in again
const http = require('node:http');
const { spawn } = require('node:child_process');
const { loadDotEnv, planStore } = require('../src/server');
const P = require('../src/chatgpt-plan');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? (process.argv[i + 1] || true) : null; };

function openBrowser(url) {
  if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

function listen(ports) {
  return new Promise((resolve, reject) => {
    const tryPort = (i) => {
      if (i >= ports.length) return reject(new Error('no free loopback port for the sign-in callback'));
      const srv = http.createServer();
      srv.once('error', () => tryPort(i + 1));
      srv.listen(ports[i], '127.0.0.1', () => resolve({ srv, port: ports[i] }));
    };
    tryPort(0);
  });
}

(async () => {
  loadDotEnv();
  const store = planStore();
  if (arg('--status')) { console.log(JSON.stringify(store.status(), null, 2)); return; }
  if (typeof arg('--set-model') === 'string') { store.setModel(arg('--set-model')); console.log(`Model set to ${arg('--set-model')}.`); return; }

  const prev = store.read();
  const savedClientId = prev?.client_id || null;
  const hostId = store.hostId();
  const { verifier, challenge } = P.pkce();
  const state = P.randomToken(32);
  const nonce = P.randomToken(32);
  const { srv, port } = await listen([1455, 1456, 1457, 1458, 1459]);
  const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
  const url = P.authorizeUrl({ clientId: savedClientId, redirectUri, state, nonce, challenge, hostId, loginHint: prev?.email || undefined });
  console.log(`Host id: ${hostId}  (${savedClientId ? 'returning sign-in, client ' + savedClientId : 'first sign-in: dynamic registration'})`);

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out after 10 minutes waiting for the browser sign-in')), 600000);
    srv.on('request', async (req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== '/auth/callback') { res.writeHead(404).end(); return; }
      const page = (msg) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><body style="font:18px system-ui;padding:40px">${msg}</body>`); };
      let cb;
      try { cb = P.parseCallback(u.href, { state, savedClientId }); }
      catch (e) {
        if (e.code === 'state_mismatch') { page('Sign-in check failed (state mismatch). Close this tab and run the sign-in again.'); return; }
        clearTimeout(timer);
        page(`Sign-in was not completed: ${String(e.message).replace(/[<>&]/g, '')}. You can close this tab.`);
        reject(e); return;
      }
      clearTimeout(timer);
      try {
        const issued = cb.clientId;
        store.saveRegistration(issued);
        const tok = await P.exchangeCode({ clientId: issued, code: cb.code, verifier, redirectUri });
        if (typeof tok.id_token !== 'string') throw new Error('OpenAI returned no ID token');
        const claims = await P.verifyIdToken(tok.id_token, { clientId: issued, nonce });
        if (prev?.sub && prev.sub !== claims.sub) throw new Error('signed in to a different ChatGPT account than the saved one; delete secrets\\chatgpt-plan.json first to switch accounts');
        const scopes = tok.scope;
        const rec = {
          client_id: issued, sub: claims.sub, email: claims.email || null, scopes,
          access_token: tok.access_token, refresh_token: tok.refresh_token || null,
          expires_at: Date.now() + Number(tok.expires_in || 3600) * 1000,
          model: (typeof arg('--model') === 'string' ? arg('--model') : null) || prev?.model || null,
          id_token_received: new Date().toISOString(),
        };
        store.save(rec);
        page(scopes.split(/\s+/).includes(P.SHARING_SCOPE)
          ? 'APS AI Bridge is connected to your ChatGPT plan. You can close this tab.'
          : 'Signed in, but permission to use your ChatGPT plan was not granted. You can close this tab.');
        resolve(rec);
      } catch (e) {
        page(`Sign-in failed: ${String(e.message).replace(/[<>&]/g, '')}. You can close this tab.`);
        reject(e);
      }
    });
  });

  console.log('Opening the OpenAI sign-in page in your browser.');
  console.log('If it does not open, paste this address into your browser:\n' + url + '\n');
  openBrowser(url);
  let rec;
  try { rec = await done; } finally { srv.close(); }

  const sharing = String(rec.scopes).split(/\s+/).includes(P.SHARING_SCOPE);
  console.log(`Signed in as ${rec.email || rec.sub}. ChatGPT plan permission: ${sharing ? 'GRANTED' : 'NOT GRANTED'}.`);
  if (!sharing) { process.exitCode = 3; return; }
  try {
    const models = await P.listPlanModels(rec.access_token);
    console.log('Models available to this ChatGPT account:');
    for (const m of models) console.log(`  ${m.slug}${m.name && m.name !== m.slug ? `  (${m.name})` : ''}`);
    if (!rec.model) console.log('\nChoose one: npm run chatgpt:signin -- --set-model <slug>');
    else console.log(`\nModel in use: ${rec.model}`);
  } catch (e) {
    console.log(`Could not list models: ${e.message}`);
  }
})().catch(e => { console.error(`Sign in with ChatGPT failed: ${e.message}`); process.exit(1); });
