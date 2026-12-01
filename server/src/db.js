'use strict';
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const db = new DatabaseSync(config.db.path);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS tenants (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT,
  role          TEXT NOT NULL DEFAULT 'owner',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agents (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                TEXT NOT NULL DEFAULT 'Assistant',
  company_name        TEXT NOT NULL DEFAULT '',
  greeting            TEXT NOT NULL DEFAULT '',
  language_mode       TEXT NOT NULL DEFAULT 'auto',
  voice_hi            TEXT NOT NULL DEFAULT 'ritu_hi_customer',
  voice_en            TEXT NOT NULL DEFAULT 'simran_en_customer',
  voice_pa            TEXT NOT NULL DEFAULT 'anand_pa_customer',
  voice_hinglish      TEXT NOT NULL DEFAULT 'simran_enhi_customer',
  pace                REAL NOT NULL DEFAULT 1.05,
  instructions        TEXT NOT NULL DEFAULT '',
  knowledge           TEXT NOT NULL DEFAULT '',
  escalation_number   TEXT NOT NULL DEFAULT '',
  business_hours      TEXT NOT NULL DEFAULT '',
  silence_prompt_sec  INTEGER NOT NULL DEFAULT 8,
  max_turns           INTEGER NOT NULL DEFAULT 30,
  is_active           INTEGER NOT NULL DEFAULT 1,
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id);

CREATE TABLE IF NOT EXISTS phone_numbers (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id    TEXT REFERENCES agents(id) ON DELETE SET NULL,
  e164        TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL DEFAULT '',
  provider    TEXT NOT NULL DEFAULT 'exotel',
  verified_at TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_numbers_tenant ON phone_numbers(tenant_id);

CREATE TABLE IF NOT EXISTS data_sources (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  name          TEXT NOT NULL,
  config        TEXT NOT NULL DEFAULT '{}',
  rows_json     TEXT NOT NULL DEFAULT '[]',
  row_count     INTEGER NOT NULL DEFAULT 0,
  sync_status   TEXT NOT NULL DEFAULT 'ok',
  sync_error    TEXT,
  last_synced_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sources_tenant ON data_sources(tenant_id);

CREATE TABLE IF NOT EXISTS calls (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id      TEXT,
  provider      TEXT NOT NULL DEFAULT 'exotel',
  call_sid      TEXT,
  stream_sid    TEXT,
  from_number   TEXT,
  to_number     TEXT,
  direction     TEXT NOT NULL DEFAULT 'inbound',
  status        TEXT NOT NULL DEFAULT 'live',
  language      TEXT,
  turns         INTEGER NOT NULL DEFAULT 0,
  duration_sec  INTEGER NOT NULL DEFAULT 0,
  transcript    TEXT NOT NULL DEFAULT '[]',
  summary       TEXT,
  error         TEXT,
  started_at    TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_calls_tenant_time ON calls(tenant_id, started_at DESC);

CREATE TABLE IF NOT EXISTS leads (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_id     TEXT REFERENCES calls(id) ON DELETE SET NULL,
  name        TEXT,
  phone       TEXT,
  destination TEXT,
  travel_dates TEXT,
  pax         TEXT,
  budget      TEXT,
  notes       TEXT,
  status      TEXT NOT NULL DEFAULT 'new',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_leads_tenant ON leads(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_events (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_id    TEXT,
  kind       TEXT NOT NULL,
  quantity   REAL NOT NULL DEFAULT 0,
  unit       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_usage_tenant ON usage_events(tenant_id, created_at DESC);
`);

process.on('exit', () => {
  try { db.close(); } catch { /* already closed */ }
});

module.exports = db;
