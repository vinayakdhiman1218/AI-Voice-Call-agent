'use strict';
const express = require('express');
const store = require('../store');
const { asyncHandler, str } = require('./helpers');
const { notFound } = require('../utils/errors');
const { pretty } = require('../utils/phone');
const { liveCount } = require('../telephony/gateway');

const router = express.Router();

const int = (v, def, max) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
};

router.get(
  '/overview',
  asyncHandler(async (req, res) => {
    const stats = store.calls.stats(req.tenant.id);
    res.json({
      stats: { ...stats, liveNow: liveCount(), leads: store.leads.count(req.tenant.id) },
      usage: store.usage.summary(req.tenant.id),
      recentCalls: store.calls.listByTenant(req.tenant.id, { limit: 5 }).map(callRow),
      numbers: store.numbers.listByTenant(req.tenant.id).length,
      sources: store.sources.listByTenant(req.tenant.id).length,
    });
  })
);

function callRow(c) {
  return {
    id: c.id,
    from: c.from_number,
    fromPretty: pretty(c.from_number),
    to: c.to_number,
    status: c.status,
    language: c.language,
    turns: c.turns,
    durationSec: c.duration_sec,
    summary: c.summary,
    startedAt: c.started_at,
    endedAt: c.ended_at,
  };
}

router.get(
  '/calls',
  asyncHandler(async (req, res) => {
    const limit = int(req.query.limit, 50, 200);
    const offset = int(req.query.offset, 0, 100000) || 0;
    res.json({ calls: store.calls.listByTenant(req.tenant.id, { limit, offset }).map(callRow) });
  })
);

router.get(
  '/calls/:id',
  asyncHandler(async (req, res) => {
    const call = store.calls.byId(req.params.id, req.tenant.id);
    if (!call) throw notFound('Call not found');
    let transcript = [];
    try { transcript = JSON.parse(call.transcript || '[]'); } catch { /* ignore */ }
    res.json({ call: { ...callRow(call), error: call.error, transcript } });
  })
);

router.get(
  '/leads',
  asyncHandler(async (req, res) => {
    res.json({
      leads: store.leads.listByTenant(req.tenant.id).map((l) => ({
        id: l.id,
        callId: l.call_id,
        name: l.name,
        phone: l.phone,
        phonePretty: pretty(l.phone),
        destination: l.destination,
        travelDates: l.travel_dates,
        pax: l.pax,
        budget: l.budget,
        notes: l.notes,
        status: l.status,
        createdAt: l.created_at,
      })),
    });
  })
);

router.put(
  '/leads/:id',
  asyncHandler(async (req, res) => {
    const status = str(req.body?.status, 20);
    if (!['new', 'contacted', 'won', 'lost'].includes(status)) {
      return res.status(400).json({ error: { code: 'bad_request', message: 'Invalid status' } });
    }
    store.leads.setStatus(req.params.id, req.tenant.id, status);
    res.json({ ok: true });
  })
);

module.exports = router;
