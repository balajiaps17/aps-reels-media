'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { Bridge } = require('../src/bridge');
const { mockAdapter } = require('../src/adapters');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aps-bridge-test-'));
}

// A stand-in that returns scripted replies in order. Each entry is a string
// or a function(ctx) -> string. Running out of script is a test failure.
function scripted(provider, replies) {
  return mockAdapter(provider, async (ctx, n) => {
    const r = replies[n - 1];
    if (r === undefined) throw new Error(`${provider} stand-in called more times than scripted (call ${n})`);
    return typeof r === 'function' ? r(ctx) : r;
  });
}

function makeBridge({ chatgpt, claude, config = {}, dir = tmpDir() } = {}) {
  const db = open(path.join(dir, 'aps.db'));
  const bridge = new Bridge({
    db,
    adapters: { chatgpt, claude },
    config: { retryDelayMs: 0, ...config },
    attachmentDir: path.join(dir, 'attachments'),
  });
  return { bridge, db, dir };
}

const action = (obj) => '```aps-action\n' + JSON.stringify(obj) + '\n```';
const task = (obj) => '```aps-task\n' + JSON.stringify(obj) + '\n```';

module.exports = { tmpDir, scripted, makeBridge, action, task };
