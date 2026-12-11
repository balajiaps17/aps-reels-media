'use strict';
// Sends one tiny real request to each configured assistant and reports the
// result. Costs a few hundred tokens per provider. Run: npm run check:live
const { loadDotEnv } = require('../src/server');
const { openaiAdapter, anthropicAdapter } = require('../src/adapters');

(async () => {
  loadDotEnv();
  let failed = 0;
  for (const a of [openaiAdapter(), anthropicAdapter()]) {
    if (!a.configured) { console.log(`${a.label}: NOT CONFIGURED (missing ${a.missing.join(', ')})`); failed++; continue; }
    const t = Date.now();
    try {
      const r = await a.send({ system: 'You are a connectivity check. Reply with exactly: OK', prompt: 'Reply with exactly: OK' });
      console.log(`${a.label}: CONNECTED - model ${r.model}, reply "${r.text.slice(0, 40)}", ${r.usage.input}+${r.usage.output} tokens, ${Date.now() - t} ms`);
    } catch (e) {
      console.log(`${a.label}: FAILED - ${e.message}`);
      failed++;
    }
  }
  process.exit(failed ? 1 : 0);
})();
