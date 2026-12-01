'use strict';
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const config = require('../config');
const logger = require('../utils/logger');

const URL_BASE = `${(process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai').replace(/^http/, 'ws')}/speech-to-text-realtime/ws`;
const PING_MS = 20_000;
const MAX_RETRIES = 5;

/**
 * Sarvam realtime STT over WebSocket.
 * Events: 'ready', 'speechStart', 'speechEnd', 'partial'({text}),
 *         'final'({text, language, confidence}), 'fatal'(Error), 'billed'({seconds})
 */
class SttStream extends EventEmitter {
  #ws = null;
  #queue = [];
  #pingTimer = null;
  #retries = 0;
  #closed = false;
  #billedSeconds = 0;

  constructor({ sampleRate, mode = 'transcribe', keyterms = [], log = logger }) {
    super();
    this.sampleRate = sampleRate;
    this.mode = mode;
    this.keyterms = keyterms;
    this.log = log;
  }

  get billedSeconds() {
    return this.#billedSeconds;
  }

  connect() {
    if (this.#closed) return;
    const qs = new URLSearchParams({
      model: config.sarvam.sttModel,
      language_code: 'auto',
      stream_type: 'fast',
      mode: this.mode,
      endpointing: 'vad',
      encoding: 'linear16',
      sample_rate: String(this.sampleRate),
      threshold: String(config.sarvam.vadThreshold),
      silence_duration_ms: String(config.sarvam.silenceMs),
      min_speech_duration_ms: String(config.sarvam.minSpeechMs),
    });
    if (this.keyterms.length) {
      qs.set('keyterms', JSON.stringify(this.keyterms.slice(0, 50).map((k) => String(k).slice(0, 64))));
    }

    const ws = new WebSocket(`${URL_BASE}?${qs}`, {
      headers: { 'api-subscription-key': config.sarvam.apiKey },
      handshakeTimeout: 8000,
    });
    this.#ws = ws;

    ws.on('open', () => {
      this.#retries = 0;
      this.#pingTimer = setInterval(() => this.#send({ event: 'ping' }), PING_MS);
      for (const chunk of this.#queue.splice(0)) this.sendAudio(chunk);
      this.emit('ready');
    });

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      this.#handle(msg);
    });

    ws.on('error', (err) => this.log.warn('stt socket error', { err: err.message }));

    ws.on('close', (code, reasonBuf) => {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
      if (this.#closed) return;
      const reason = reasonBuf?.toString() || '';
      // 1003 = bad key / quota, 4000 = bad params → never retry.
      if (code === 1003 || code === 4000) {
        this.emit('fatal', new Error(`Sarvam STT rejected the connection (${code}): ${reason}`));
        return;
      }
      if (this.#retries >= MAX_RETRIES) {
        this.emit('fatal', new Error(`Sarvam STT unavailable after ${MAX_RETRIES} retries`));
        return;
      }
      const delay = Math.min(200 * 2 ** this.#retries, 3000) + Math.random() * 150;
      this.#retries += 1;
      this.log.warn('stt reconnecting', { code, attempt: this.#retries, delay: Math.round(delay) });
      setTimeout(() => this.connect(), delay);
    });
  }

  #handle(msg) {
    switch (msg.event) {
      case 'vad.speech_start':
        this.emit('speechStart');
        break;
      case 'vad.speech_end':
        this.emit('speechEnd');
        break;
      case 'transcript.partial': {
        const text = msg.text || msg.transcript || '';
        if (text.trim()) this.emit('partial', { text, language: msg.language || null });
        break;
      }
      case 'transcript.final': {
        const text = msg.text || msg.transcript || '';
        if (text.trim()) {
          this.emit('final', {
            text,
            language: msg.language || null,
            confidence: msg.language_confidence ?? null,
          });
        }
        break;
      }
      case 'session.end':
        if (typeof msg.audio_duration_s === 'number') {
          this.#billedSeconds = msg.audio_duration_s;
          this.emit('billed', { seconds: msg.audio_duration_s });
        }
        break;
      case 'error': {
        const err = new Error(`${msg.code || 'stt_error'}: ${msg.message || 'unknown'}`);
        if (msg.is_fatal) this.emit('fatal', err);
        else this.log.warn('stt non-fatal', { err: err.message });
        break;
      }
      default:
        break;
    }
  }

  #send(obj) {
    if (this.#ws?.readyState === WebSocket.OPEN) {
      try { this.#ws.send(JSON.stringify(obj)); } catch { /* socket closing */ }
      return true;
    }
    return false;
  }

  /** Feed one chunk of 16-bit little-endian mono PCM. Keep chunks near 100 ms. */
  sendAudio(pcm) {
    if (this.#closed) return;
    const payload = { event: 'audio_input', audio: pcm.toString('base64') };
    if (!this.#send(payload)) {
      // Buffer a little audio while reconnecting, then drop the oldest.
      this.#queue.push(pcm);
      if (this.#queue.length > 50) this.#queue.shift();
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#pingTimer);
    this.#queue.length = 0;
    this.#send({ event: 'end' });
    const ws = this.#ws;
    if (!ws) return;
    setTimeout(() => {
      try { ws.close(1000); } catch { /* already gone */ }
    }, 50);
  }
}

module.exports = SttStream;
