'use strict';
const crypto = require('node:crypto');
const db = require('./db');

const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();

const DEFAULT_AGENT = {
  name: 'Assistant',
  language_mode: 'auto',
  voice_hi: 'ritu_hi_customer',
  voice_en: 'simran_en_customer',
  voice_pa: 'anand_pa_customer',
  voice_hinglish: 'simran_enhi_customer',
  pace: 1.05,
  silence_prompt_sec: 8,
  max_turns: 30,
};

// ─── tenants & users ──────────────────────────────────────────────────────
const tenants = {
  create({ slug, name }) {
    const tid = id();
    db.prepare('INSERT INTO tenants (id, slug, name) VALUES (?,?,?)').run(tid, slug, name);
    return tenants.byId(tid);
  },
  byId(tid) {
    return db.prepare('SELECT * FROM tenants WHERE id = ?').get(tid) || null;
  },
  bySlug(slug) {
    return db.prepare('SELECT * FROM tenants WHERE slug = ?').get(slug) || null;
  },
};

const users = {
  create({ tenantId, email, passwordHash, name, role = 'owner' }) {
    const uid = id();
    db.prepare(
      'INSERT INTO users (id, tenant_id, email, password_hash, name, role) VALUES (?,?,?,?,?,?)'
    ).run(uid, tenantId, email.toLowerCase(), passwordHash, name || null, role);
    return users.byId(uid);
  },
  byId(uid) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(uid) || null;
  },
  byEmail(email) {
    return db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase()) || null;
  },
  listByTenant(tenantId) {
    return db
      .prepare('SELECT id, email, name, role, created_at FROM users WHERE tenant_id = ? ORDER BY created_at')
      .all(tenantId);
  },
};

// ─── agents ───────────────────────────────────────────────────────────────
const AGENT_FIELDS = [
  'name', 'company_name', 'greeting', 'language_mode',
  'voice_hi', 'voice_en', 'voice_pa', 'voice_hinglish', 'pace',
  'instructions', 'knowledge', 'escalation_number', 'business_hours',
  'silence_prompt_sec', 'max_turns', 'is_active',
];

const agents = {
  create({ tenantId, companyName, name, greeting }) {
    const aid = id();
    db.prepare(
      `INSERT INTO agents (id, tenant_id, name, company_name, greeting, language_mode,
         voice_hi, voice_en, voice_pa, voice_hinglish, pace, silence_prompt_sec, max_turns)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      aid, tenantId, name || DEFAULT_AGENT.name, companyName || '', greeting || '',
      DEFAULT_AGENT.language_mode, DEFAULT_AGENT.voice_hi, DEFAULT_AGENT.voice_en,
      DEFAULT_AGENT.voice_pa, DEFAULT_AGENT.voice_hinglish, DEFAULT_AGENT.pace,
      DEFAULT_AGENT.silence_prompt_sec, DEFAULT_AGENT.max_turns
    );
    return agents.byId(aid);
  },
  byId(aid) {
    return db.prepare('SELECT * FROM agents WHERE id = ?').get(aid) || null;
  },
  firstForTenant(tenantId) {
    return db.prepare('SELECT * FROM agents WHERE tenant_id = ? LIMIT 1').get(tenantId) || null;
  },
  update(aid, tenantId, patch) {
    const keys = Object.keys(patch).filter((k) => AGENT_FIELDS.includes(k));
    if (!keys.length) return agents.byId(aid);
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => patch[k]);
    db.prepare(`UPDATE agents SET ${sets}, updated_at = ? WHERE id = ? AND tenant_id = ?`)
      .run(...values, now(), aid, tenantId);
    return agents.byId(aid);
  },
};

// ─── phone numbers ────────────────────────────────────────────────────────
const numbers = {
  add({ tenantId, agentId, e164, label, provider = 'exotel' }) {
    const nid = id();
    db.prepare(
      'INSERT INTO phone_numbers (id, tenant_id, agent_id, e164, label, provider) VALUES (?,?,?,?,?,?)'
    ).run(nid, tenantId, agentId || null, e164, label || '', provider);
    return numbers.byId(nid);
  },
  byId(nid) {
    return db.prepare('SELECT * FROM phone_numbers WHERE id = ?').get(nid) || null;
  },
  listByTenant(tenantId) {
    return db.prepare('SELECT * FROM phone_numbers WHERE tenant_id = ? ORDER BY created_at').all(tenantId);
  },
  resolve(e164) {
    return db.prepare('SELECT * FROM phone_numbers WHERE e164 = ?').get(e164) || null;
  },
  markVerified(nid) {
    db.prepare('UPDATE phone_numbers SET verified_at = ? WHERE id = ?').run(now(), nid);
  },
  remove(nid, tenantId) {
    db.prepare('DELETE FROM phone_numbers WHERE id = ? AND tenant_id = ?').run(nid, tenantId);
  },
};

// ─── data sources ─────────────────────────────────────────────────────────
const sources = {
  create({ tenantId, kind, name, config = {}, rows = [] }) {
    const sid = id();
    db.prepare(
      `INSERT INTO data_sources (id, tenant_id, kind, name, config, rows_json, row_count, last_synced_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(sid, tenantId, kind, name, JSON.stringify(config), JSON.stringify(rows), rows.length, now());
    return sources.byId(sid);
  },
  byId(sid) {
    return db.prepare('SELECT * FROM data_sources WHERE id = ?').get(sid) || null;
  },
  listByTenant(tenantId) {
    return db
      .prepare(
        `SELECT id, kind, name, config, row_count, sync_status, sync_error, last_synced_at, created_at
         FROM data_sources WHERE tenant_id = ? ORDER BY created_at DESC`
      )
      .all(tenantId);
  },
  rowsForTenant(tenantId) {
    return db.prepare('SELECT id, name, rows_json FROM data_sources WHERE tenant_id = ?').all(tenantId);
  },
  replaceRows(sid, tenantId, rows, { status = 'ok', error = null } = {}) {
    db.prepare(
      `UPDATE data_sources SET rows_json = ?, row_count = ?, sync_status = ?, sync_error = ?, last_synced_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(JSON.stringify(rows), rows.length, status, error, now(), sid, tenantId);
    return sources.byId(sid);
  },
  markError(sid, tenantId, error) {
    db.prepare('UPDATE data_sources SET sync_status = ?, sync_error = ? WHERE id = ? AND tenant_id = ?')
      .run('error', String(error).slice(0, 500), sid, tenantId);
  },
  remove(sid, tenantId) {
    db.prepare('DELETE FROM data_sources WHERE id = ? AND tenant_id = ?').run(sid, tenantId);
  },
};

// ─── calls ────────────────────────────────────────────────────────────────
const calls = {
  start({ tenantId, agentId, provider, callSid, streamSid, from, to, direction = 'inbound' }) {
    const cid = id();
    db.prepare(
      `INSERT INTO calls (id, tenant_id, agent_id, provider, call_sid, stream_sid, from_number, to_number, direction)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(cid, tenantId, agentId || null, provider, callSid || null, streamSid || null, from || null, to || null, direction);
    return cid;
  },
  finish(cid, { status, language, turns, durationSec, transcript, summary, error }) {
    db.prepare(
      `UPDATE calls SET status = ?, language = ?, turns = ?, duration_sec = ?, transcript = ?,
         summary = ?, error = ?, ended_at = ? WHERE id = ?`
    ).run(
      status, language || null, turns || 0, Math.round(durationSec || 0),
      JSON.stringify(transcript || []), summary || null, error || null, now(), cid
    );
  },
  byId(cid, tenantId) {
    return db.prepare('SELECT * FROM calls WHERE id = ? AND tenant_id = ?').get(cid, tenantId) || null;
  },
  setSummary(cid, summary) {
    db.prepare('UPDATE calls SET summary = ? WHERE id = ?').run(String(summary).slice(0, 500), cid);
  },
  listByTenant(tenantId, { limit = 50, offset = 0 } = {}) {
    return db
      .prepare(
        `SELECT id, from_number, to_number, status, language, turns, duration_sec, summary, started_at, ended_at
         FROM calls WHERE tenant_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?`
      )
      .all(tenantId, limit, offset);
  },
  stats(tenantId) {
    const total = db.prepare('SELECT COUNT(*) AS c FROM calls WHERE tenant_id = ?').get(tenantId).c;
    const today = db
      .prepare("SELECT COUNT(*) AS c FROM calls WHERE tenant_id = ? AND date(started_at) = date('now')")
      .get(tenantId).c;
    const minutes = db
      .prepare('SELECT COALESCE(SUM(duration_sec), 0) AS s FROM calls WHERE tenant_id = ?')
      .get(tenantId).s;
    const live = db
      .prepare("SELECT COUNT(*) AS c FROM calls WHERE tenant_id = ? AND status = 'live'")
      .get(tenantId).c;
    return { total, today, minutes: Math.round(minutes / 60), live };
  },
  closeStale() {
    db.prepare(
      `UPDATE calls SET status = 'interrupted', ended_at = datetime('now')
       WHERE status = 'live'`
    ).run();
  },
};

// ─── leads ────────────────────────────────────────────────────────────────
const leads = {
  create({ tenantId, callId, name, phone, destination, travelDates, pax, budget, notes }) {
    const lid = id();
    db.prepare(
      `INSERT INTO leads (id, tenant_id, call_id, name, phone, destination, travel_dates, pax, budget, notes)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      lid, tenantId, callId || null, name || null, phone || null, destination || null,
      travelDates || null, pax || null, budget || null, notes || null
    );
    return lid;
  },
  listByTenant(tenantId, { limit = 200 } = {}) {
    return db
      .prepare('SELECT * FROM leads WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(tenantId, limit);
  },
  setStatus(lid, tenantId, status) {
    db.prepare('UPDATE leads SET status = ? WHERE id = ? AND tenant_id = ?').run(status, lid, tenantId);
  },
  count(tenantId) {
    return db.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id = ?').get(tenantId).c;
  },
};

// ─── usage ────────────────────────────────────────────────────────────────
const usage = {
  track({ tenantId, callId, kind, quantity, unit }) {
    db.prepare(
      'INSERT INTO usage_events (id, tenant_id, call_id, kind, quantity, unit) VALUES (?,?,?,?,?,?)'
    ).run(id(), tenantId, callId || null, kind, quantity, unit);
  },
  summary(tenantId) {
    return db
      .prepare(
        `SELECT kind, unit, ROUND(SUM(quantity), 3) AS total
         FROM usage_events WHERE tenant_id = ? GROUP BY kind, unit`
      )
      .all(tenantId);
  },
};

module.exports = { db, id, now, tenants, users, agents, numbers, sources, calls, leads, usage };
