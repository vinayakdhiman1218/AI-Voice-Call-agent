'use strict';
const config = require('../config');
const logger = require('../utils/logger');
const store = require('../store');
const SttStream = require('./stt');
const { synthesize, billedChars } = require('./tts');
const { streamChat, jsonChat } = require('./llm');
const SentenceChunker = require('./chunker');
const AudioPacer = require('./pacer');
const knowledge = require('./knowledge');
const lang = require('./language');
const prompts = require('./prompts');

const HISTORY_TURNS = 12;
const BARGE_IN_MIN_CHARS = 2;

/** One live phone call. */
class CallSession {
  constructor({ transport, tenant, agent, callSid, streamSid, from, to, provider }) {
    this.transport = transport;
    this.tenant = tenant;
    this.agent = agent;
    this.callSid = callSid;
    this.streamSid = streamSid;
    this.from = from;
    this.to = to;
    this.provider = provider;

    this.log = logger.child({ call: callSid || streamSid, tenant: tenant.slug });
    this.language = lang.initialLanguage(agent);
    this.history = [];
    this.transcript = [];
    this.turns = 0;
    this.startedAt = Date.now();
    this.ended = false;
    this.greeted = false;
    this.pendingTransfer = false;

    this.sttSeconds = 0;
    this.ttsChars = 0;
    this.llmTokens = 0;

    this.replyAbort = null;
    this.silenceTimer = null;
    this.silenceStrikes = 0;
    this.maxDurationTimer = null;

    this.callId = store.calls.start({
      tenantId: tenant.id,
      agentId: agent.id,
      provider,
      callSid,
      streamSid,
      from,
      to,
    });

    this.pacer = new AudioPacer({
      sampleRate: config.telephony.sampleRate,
      send: (frame) => this.transport.sendAudio(frame),
      onDrained: () => this.#onSpeechDrained(),
    });
  }

  // ── lifecycle ───────────────────────────────────────────────────────────
  async start() {
    this.stt = new SttStream({
      sampleRate: config.telephony.sampleRate,
      mode: 'transcribe',
      keyterms: knowledge.keyterms(this.tenant.id, [this.agent.company_name, this.agent.name]),
      log: this.log,
    });

    this.stt.on('speechStart', () => this.#onSpeechStart());
    this.stt.on('partial', ({ text }) => this.#onPartial(text));
    this.stt.on('final', (payload) => this.#onFinal(payload));
    this.stt.on('billed', ({ seconds }) => { this.sttSeconds = seconds; });
    this.stt.on('fatal', (err) => this.#onFatal(err));
    this.stt.connect();

    this.maxDurationTimer = setTimeout(
      () => this.#wrapUp('tooLong'),
      config.limits.maxCallDurationSec * 1000
    );

    const greeting = this.agent.greeting?.trim() || prompts.defaultGreeting(this.agent);
    this.greeted = true;
    this.#record('agent', greeting);
    await this.#speak(greeting);
  }

  /** Caller audio in (16-bit mono PCM at config sample rate). */
  onAudio(pcm) {
    if (this.ended) return;
    this.stt?.sendAudio(pcm);
  }

  onDtmf(digit) {
    if (digit === '0' && this.agent.escalation_number) this.#transfer();
  }

  async close(reason = 'completed') {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.silenceTimer);
    clearTimeout(this.maxDurationTimer);
    this.replyAbort?.abort();
    this.pacer.stop();
    this.stt?.close();

    const durationSec = (Date.now() - this.startedAt) / 1000;
    store.calls.finish(this.callId, {
      status: reason,
      language: this.language,
      turns: this.turns,
      durationSec,
      transcript: this.transcript,
    });
    this.#trackUsage(durationSec);
    this.log.info('call ended', { reason, turns: this.turns, sec: Math.round(durationSec) });

    // Summary + lead extraction must not block socket teardown.
    this.#analyse().catch((err) => this.log.warn('analysis failed', { err: err.message }));
  }

  // ── speech in ───────────────────────────────────────────────────────────
  #onSpeechStart() {
    this.#clearSilenceTimer();
    // Interrupt only if we are actually talking; this is the barge-in path.
    if (this.pacer.speaking || this.replyAbort) this.#interrupt('vad');
  }

  #onPartial(text) {
    if (text.trim().length >= BARGE_IN_MIN_CHARS && (this.pacer.speaking || this.replyAbort)) {
      this.#interrupt('partial');
    }
  }

  #interrupt(source) {
    const dropped = this.pacer.clear();
    if (dropped) this.transport.clearAudio?.();
    if (this.replyAbort) {
      this.replyAbort.abort();
      this.replyAbort = null;
    }
    if (dropped) this.log.debug('barge-in', { source });
  }

  async #onFinal({ text, language: sttLang }) {
    if (this.ended) return;
    const utterance = text.trim();
    if (!utterance) return;

    this.#clearSilenceTimer();
    this.silenceStrikes = 0;
    this.language = lang.resolve(sttLang, utterance);
    this.turns += 1;
    this.#record('user', utterance);

    if (this.turns > this.agent.max_turns) {
      await this.#wrapUp('tooLong');
      return;
    }
    await this.#respond(utterance);
  }

  // ── speech out ──────────────────────────────────────────────────────────
  async #respond(utterance) {
    const abort = new AbortController();
    this.replyAbort = abort;

    const context = knowledge.buildContext({
      tenantId: this.tenant.id,
      knowledge: this.agent.knowledge,
      query: utterance,
      history: this.history,
    });
    const messages = [
      {
        role: 'system',
        content: prompts.systemPrompt({
          agent: this.agent,
          language: this.language,
          context,
          callerNumber: this.from,
          nowIst: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
        }),
      },
      ...this.history.slice(-HISTORY_TURNS),
    ];

    const speakLang = this.language;
    const voice = lang.voiceFor(this.agent, speakLang);
    let spokenAny = false;
    const pipeline = [];

    const chunker = new SentenceChunker((segment) => {
      spokenAny = true;
      pipeline.push(
        this.#streamSegment(segment, { lang: speakLang, voice, signal: abort.signal })
      );
    });

    let full = '';
    try {
      const { text, usage } = await streamChat({
        messages,
        signal: abort.signal,
        onToken: (delta) => {
          full += delta;
          chunker.push(delta);
        },
      });
      full = text || full;
      if (usage?.total_tokens) this.llmTokens += usage.total_tokens;
      chunker.flush();
      await Promise.all(pipeline);
    } catch (err) {
      if (abort.signal.aborted) return; // caller interrupted: nothing to do
      this.log.error('reply failed', { err: err.message });
      if (!spokenAny) await this.#speak(prompts.phrase('trouble', this.language));
      this.replyAbort = null;
      this.#armSilenceTimer();
      return;
    }

    if (abort.signal.aborted) return;
    this.replyAbort = null;

    const clean = prompts.stripTags(full);
    if (clean) this.#record('agent', clean);

    const tags = prompts.detectTags(full);
    if (tags.transfer && this.agent.escalation_number) {
      this.pendingTransfer = true;
      return; // handled once audio drains
    }
    if (tags.end) {
      this.pendingEnd = true;
      return;
    }
    this.#armSilenceTimer();
  }

  /** Synthesize one segment and pace it out. Sequential per segment to keep order. */
  async #streamSegment(segment, { lang: l, voice, signal }) {
    if (signal.aborted || this.ended) return;
    this.ttsChars += billedChars(segment);
    try {
      for await (const pcm of synthesize(segment, {
        lang: l,
        voice,
        pace: this.agent.pace,
        sampleRate: config.telephony.sampleRate,
        signal,
      })) {
        if (signal.aborted || this.ended) return;
        this.pacer.write(pcm);
      }
      this.pacer.end();
    } catch (err) {
      if (!signal.aborted) this.log.warn('tts failed', { err: err.message });
    }
  }

  /** Speak a fixed phrase (greeting, silence prompt, goodbye). */
  async #speak(text) {
    const abort = new AbortController();
    const voice = lang.voiceFor(this.agent, this.language);
    await this.#streamSegment(text, { lang: this.language, voice, signal: abort.signal });
    this.#armSilenceTimer();
  }

  #onSpeechDrained() {
    if (this.ended) return;
    if (this.pendingTransfer) {
      this.pendingTransfer = false;
      this.#transfer();
      return;
    }
    if (this.pendingEnd) {
      this.pendingEnd = false;
      this.#hangup('completed');
    }
  }

  // ── silence / escalation ────────────────────────────────────────────────
  #armSilenceTimer() {
    this.#clearSilenceTimer();
    if (this.ended) return;
    const base = (this.agent.silence_prompt_sec || 8) * 1000;
    this.silenceTimer = setTimeout(() => this.#onSilence(), base + this.pacer.pendingMs);
  }

  #clearSilenceTimer() {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  async #onSilence() {
    if (this.ended || this.pacer.speaking) {
      this.#armSilenceTimer();
      return;
    }
    this.silenceStrikes += 1;
    if (this.silenceStrikes === 1) {
      const line = prompts.phrase('stillThere', this.language);
      this.#record('agent', line);
      await this.#speak(line);
      return;
    }
    await this.#wrapUp('goodbye');
  }

  async #wrapUp(phraseKey) {
    if (this.ended) return;
    this.#clearSilenceTimer();
    const line = prompts.phrase(phraseKey, this.language);
    this.#record('agent', line);
    this.pendingEnd = true;
    await this.#speak(line);
    // Safety net if the drain callback never fires.
    setTimeout(() => this.#hangup('completed'), this.pacer.pendingMs + 1500);
  }

  async #transfer() {
    if (this.ended) return;
    const target = this.agent.escalation_number;
    if (!target) return;
    this.log.info('transferring', { target });
    const ok = await this.transport.transfer(target).catch((err) => {
      this.log.warn('transfer failed', { err: err.message });
      return false;
    });
    if (ok) {
      store.calls.finish(this.callId, {
        status: 'transferred',
        language: this.language,
        turns: this.turns,
        durationSec: (Date.now() - this.startedAt) / 1000,
        transcript: this.transcript,
      });
      this.ended = true;
      this.pacer.stop();
      this.stt?.close();
    } else {
      await this.#speak(prompts.phrase('trouble', this.language));
      this.#hangup('completed');
    }
  }

  #hangup(reason) {
    if (this.ended) return;
    this.transport.hangup().catch(() => {});
    this.close(reason);
  }

  async #onFatal(err) {
    this.log.error('speech pipeline failed', { err: err.message });
    if (this.ended) return;
    store.calls.finish(this.callId, {
      status: 'failed',
      language: this.language,
      turns: this.turns,
      durationSec: (Date.now() - this.startedAt) / 1000,
      transcript: this.transcript,
      error: err.message,
    });
    try {
      await this.#speak(prompts.phrase('trouble', this.language));
    } catch { /* speech may also be down */ }
    this.#hangup('failed');
  }

  // ── bookkeeping ─────────────────────────────────────────────────────────
  #record(role, text) {
    const entry = { role, text, at: new Date().toISOString() };
    this.transcript.push(entry);
    this.history.push({ role: role === 'user' ? 'user' : 'assistant', content: text });
    if (this.history.length > HISTORY_TURNS * 2) this.history.splice(0, 2);
  }

  #trackUsage(durationSec) {
    const t = this.tenant.id;
    const c = this.callId;
    store.usage.track({ tenantId: t, callId: c, kind: 'call', quantity: durationSec / 60, unit: 'minutes' });
    if (this.sttSeconds) {
      store.usage.track({ tenantId: t, callId: c, kind: 'stt', quantity: this.sttSeconds / 60, unit: 'minutes' });
    }
    if (this.ttsChars) {
      store.usage.track({ tenantId: t, callId: c, kind: 'tts', quantity: this.ttsChars, unit: 'characters' });
    }
    if (this.llmTokens) {
      store.usage.track({ tenantId: t, callId: c, kind: 'llm', quantity: this.llmTokens, unit: 'tokens' });
    }
  }

  async #analyse() {
    if (this.transcript.filter((t) => t.role === 'user').length === 0) return;
    const { data } = await jsonChat({ messages: prompts.extractionMessages(this.transcript, this.agent) });
    if (!data) return;
    if (data.summary) store.calls.setSummary(this.callId, data.summary);
    if (data.is_lead) {
      const l = data.lead || {};
      store.leads.create({
        tenantId: this.tenant.id,
        callId: this.callId,
        name: l.name || null,
        phone: this.from,
        destination: l.destination || null,
        travelDates: l.travel_dates || null,
        pax: l.pax ? String(l.pax) : null,
        budget: l.budget || null,
        notes: l.notes || data.summary || null,
      });
      this.log.info('lead captured');
    }
  }
}

module.exports = CallSession;
