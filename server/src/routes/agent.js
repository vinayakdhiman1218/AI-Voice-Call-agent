'use strict';
const express = require('express');
const config = require('../config');
const store = require('../store');
const { asyncHandler, str } = require('./helpers');
const { notFound, badRequest } = require('../utils/errors');
const { toE164, isValidE164, pretty } = require('../utils/phone');
const { liveCount } = require('../telephony/gateway');

const router = express.Router();

const SARVAM_VOICES = {
  hi: ['ritu_hi_customer', 'sanchita_hi_assistant', 'shubh_hi_customer', 'aarti_hi_customer', 'simran_hi_assistant'],
  en: ['simran_en_customer', 'neha_en_customer', 'shalini_en_customer', 'ishita_en_customer', 'sophia_en_conversational'],
  pa: ['anand_pa_customer', 'anand_pa_conversation', 'harpreet_pa_narration', 'jaspal_pa_banking'],
  hinglish: ['simran_enhi_customer', 'ishita_enhi_customer', 'shalini_enhi_customer', 'sunny_enhi_customer'],
};

const NUM = (v, min, max, def) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};

function agentView(agent) {
  return {
    id: agent.id,
    name: agent.name,
    companyName: agent.company_name,
    greeting: agent.greeting,
    languageMode: agent.language_mode,
    voices: { hi: agent.voice_hi, en: agent.voice_en, pa: agent.voice_pa, hinglish: agent.voice_hinglish },
    pace: agent.pace,
    instructions: agent.instructions,
    knowledge: agent.knowledge,
    escalationNumber: agent.escalation_number,
    businessHours: agent.business_hours,
    silencePromptSec: agent.silence_prompt_sec,
    maxTurns: agent.max_turns,
    isActive: !!agent.is_active,
    updatedAt: agent.updated_at,
  };
}

function requireAgent(req) {
  const agent = store.agents.firstForTenant(req.tenant.id);
  if (!agent) throw notFound('Agent not found');
  return agent;
}

router.get(
  '/agent',
  asyncHandler(async (req, res) => {
    res.json({ agent: agentView(requireAgent(req)), voiceOptions: SARVAM_VOICES });
  })
);

router.put(
  '/agent',
  asyncHandler(async (req, res) => {
    const agent = requireAgent(req);
    const b = req.body || {};
    const patch = {};

    if (b.name !== undefined) patch.name = str(b.name, 60) || 'Assistant';
    if (b.companyName !== undefined) patch.company_name = str(b.companyName, 120);
    if (b.greeting !== undefined) patch.greeting = str(b.greeting, 600);
    if (b.languageMode !== undefined) {
      const m = str(b.languageMode, 20);
      patch.language_mode = ['auto', 'hi', 'en', 'pa', 'hinglish'].includes(m) ? m : 'auto';
    }
    if (b.voices) {
      if (b.voices.hi) patch.voice_hi = str(b.voices.hi, 60);
      if (b.voices.en) patch.voice_en = str(b.voices.en, 60);
      if (b.voices.pa) patch.voice_pa = str(b.voices.pa, 60);
      if (b.voices.hinglish) patch.voice_hinglish = str(b.voices.hinglish, 60);
    }
    if (b.pace !== undefined) patch.pace = NUM(b.pace, 0.5, 2, 1.05);
    if (b.instructions !== undefined) patch.instructions = str(b.instructions, 4000);
    if (b.knowledge !== undefined) patch.knowledge = str(b.knowledge, 8000);
    if (b.escalationNumber !== undefined) {
      const e = str(b.escalationNumber, 20);
      if (e && !isValidE164(toE164(e))) throw badRequest('Escalation number looks invalid');
      patch.escalation_number = e ? toE164(e) : '';
    }
    if (b.businessHours !== undefined) patch.business_hours = str(b.businessHours, 200);
    if (b.silencePromptSec !== undefined) patch.silence_prompt_sec = Math.round(NUM(b.silencePromptSec, 3, 30, 8));
    if (b.maxTurns !== undefined) patch.max_turns = Math.round(NUM(b.maxTurns, 4, 100, 30));
    if (b.isActive !== undefined) patch.is_active = b.isActive ? 1 : 0;

    const updated = store.agents.update(agent.id, req.tenant.id, patch);
    res.json({ agent: agentView(updated) });
  })
);

// ── phone numbers ─────────────────────────────────────────────────────────
router.get(
  '/numbers',
  asyncHandler(async (req, res) => {
    const numbers = store.numbers.listByTenant(req.tenant.id).map((n) => ({
      id: n.id,
      e164: n.e164,
      pretty: pretty(n.e164),
      label: n.label,
      provider: n.provider,
      verifiedAt: n.verified_at,
    }));
    res.json({
      numbers,
      streamUrl: config.publicUrl
        ? `${config.publicUrl.replace(/^http/, 'ws')}/stream/exotel?sample-rate=${config.telephony.sampleRate}${
            config.telephony.streamToken ? '&token=' + config.telephony.streamToken : ''
          }`
        : null,
      liveCalls: liveCount(),
    });
  })
);

router.post(
  '/numbers',
  asyncHandler(async (req, res) => {
    const e164 = toE164(str(req.body?.e164, 20));
    if (!isValidE164(e164)) throw badRequest('Enter a valid phone number, e.g. +911141234567');
    if (store.numbers.resolve(e164)) throw badRequest('That number is already connected');
    const agent = store.agents.firstForTenant(req.tenant.id);
    const number = store.numbers.add({
      tenantId: req.tenant.id,
      agentId: agent?.id,
      e164,
      label: str(req.body?.label, 60),
    });
    res.status(201).json({ number: { id: number.id, e164: number.e164, pretty: pretty(number.e164) } });
  })
);

router.delete(
  '/numbers/:id',
  asyncHandler(async (req, res) => {
    store.numbers.remove(req.params.id, req.tenant.id);
    res.json({ ok: true });
  })
);

module.exports = router;
