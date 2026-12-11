'use strict';
// Persistent storage (SQLite, built into Node >= 22.13). One file holds the
// whole history, so restarting the app never loses messages or approvals.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Every message in the shared conversation. id gives total order; uid makes
-- every insert idempotent (a resend with the same uid is a no-op).
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uid         TEXT UNIQUE NOT NULL,
  thread      TEXT NOT NULL DEFAULT 'main',
  ts          TEXT NOT NULL,
  sender      TEXT NOT NULL CHECK (sender IN ('balaji','chatgpt','claude','system')),
  content     TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  parent_uid  TEXT,
  hop         INTEGER NOT NULL DEFAULT 0,
  kind        TEXT NOT NULL DEFAULT 'chat',
  content_sha TEXT NOT NULL,
  meta        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread, id);

-- Outbox: which message must still reach which assistant. Survives restarts,
-- so a crash mid-call resumes instead of dropping or double-sending.
CREATE TABLE IF NOT EXISTS deliveries (
  message_uid TEXT NOT NULL,
  target      TEXT NOT NULL CHECK (target IN ('chatgpt','claude')),
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | skipped
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  reply_uid   TEXT,
  updated     TEXT NOT NULL,
  PRIMARY KEY (message_uid, target)
);

CREATE TABLE IF NOT EXISTS attachments (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  mime     TEXT NOT NULL,
  size     INTEGER NOT NULL,
  sha256   TEXT,
  path     TEXT,
  url      TEXT,
  note     TEXT,
  created  TEXT NOT NULL
);

-- One row per video moving through the 10 approval stages.
CREATE TABLE IF NOT EXISTS items (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  current_stage     INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'active', -- active|paused|rejected|cancelled|authorised
  paused_reason     TEXT,
  correction_cycles INTEGER NOT NULL DEFAULT 0,
  brief             TEXT,
  created           TEXT NOT NULL,
  updated           TEXT NOT NULL
);

-- Every attempted stage action, accepted or refused: the approval record.
CREATE TABLE IF NOT EXISTS approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     TEXT NOT NULL,
  stage       INTEGER,
  action      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  ts          TEXT NOT NULL,
  note        TEXT,
  score       REAL,
  sources     TEXT NOT NULL DEFAULT '[]',
  message_uid TEXT,
  accepted    INTEGER NOT NULL,
  reason      TEXT,
  warnings    TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS usage (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            TEXT NOT NULL,
  provider      TEXT NOT NULL,
  model         TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  message_uid   TEXT
);

-- Real platform numbers only. source says where they came from.
CREATE TABLE IF NOT EXISTS analytics (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     TEXT NOT NULL,
  platform    TEXT NOT NULL CHECK (platform IN ('instagram','youtube')),
  checkpoint  TEXT NOT NULL CHECK (checkpoint IN ('24h','72h','7d')),
  metrics     TEXT NOT NULL,
  source      TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  ts          TEXT NOT NULL,
  UNIQUE (item_id, platform, checkpoint)
);

-- Work Claude hands to Scout / James. Recorded only: no executor is wired in.
CREATE TABLE IF NOT EXISTS tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     TEXT,
  agent       TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'recorded',
  message_uid TEXT,
  ts          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connection_status (
  provider   TEXT PRIMARY KEY,
  state      TEXT NOT NULL,
  detail     TEXT,
  updated    TEXT NOT NULL
);
`;

function now() { return new Date().toISOString(); }

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

module.exports = { open, now };
