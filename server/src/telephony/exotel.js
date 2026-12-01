'use strict';
const WebSocket = require('ws');
const logger = require('../utils/logger');
const { toE164 } = require('../utils/phone');

// CallSids whose stream was closed so the flow can hand over to a human.
// Read by the Passthru applet endpoint. Entries expire after 10 minutes.
const transferRequests = new Map();
const TRANSFER_TTL_MS = 10 * 60 * 1000;

function requestTransfer(callSid) {
  transferRequests.set(callSid, Date.now());
  for (const [sid, at] of transferRequests) {
    if (Date.now() - at > TRANSFER_TTL_MS) transferRequests.delete(sid);
  }
}

function consumeTransfer(callSid) {
  const at = transferRequests.get(callSid);
  if (!at) return false;
  transferRequests.delete(callSid);
  return Date.now() - at <= TRANSFER_TTL_MS;
}

/**
 * Exotel AgentStream (Voicebot Applet) bidirectional transport.
 * In:  connected, start, media, dtmf, mark, stop (JSON)
 * Out: media, clear (JSON). Audio is base64 16-bit mono little-endian PCM.
 */
class ExotelTransport {
  #seq = 1;

  constructor(ws, { log = logger } = {}) {
    this.ws = ws;
    this.log = log;
    this.streamSid = null;
    this.callSid = null;
    this.from = '';
    this.to = '';
  }

  /** Parse an inbound frame into a normalised event, or null to ignore. */
  handleFrame(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return null; }

    switch (msg.event) {
      case 'connected':
        return { type: 'connected' };
      case 'start': {
        const s = msg.start || {};
        this.streamSid = msg.stream_sid || s.stream_sid || null;
        this.callSid = s.call_sid || null;
        this.from = toE164(s.from);
        this.to = toE164(s.to);
        return {
          type: 'start',
          callSid: this.callSid,
          streamSid: this.streamSid,
          from: this.from,
          to: this.to,
          custom: s.custom_parameters || {},
        };
      }
      case 'media': {
        const payload = msg.media?.payload;
        return payload ? { type: 'audio', pcm: Buffer.from(payload, 'base64') } : null;
      }
      case 'dtmf':
        return { type: 'dtmf', digit: msg.dtmf?.digit != null ? String(msg.dtmf.digit) : '' };
      case 'stop':
        return { type: 'stop', reason: msg.stop?.reason || 'stopped' };
      default:
        return null;
    }
  }

  #send(obj) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    try { this.ws.send(JSON.stringify(obj)); } catch { /* socket closing */ }
  }

  sendAudio(pcm) {
    this.#send({
      event: 'media',
      sequence_number: this.#seq++,
      stream_sid: this.streamSid,
      media: { payload: pcm.toString('base64') },
    });
  }

  /** Drop audio Exotel has buffered but not yet played (barge-in). */
  clearAudio() {
    this.#send({ event: 'clear', stream_sid: this.streamSid });
  }

  /** Closing the stream moves the call to the next applet (Passthru → Hangup). */
  async hangup() {
    try { this.ws.close(1000, 'completed'); } catch { /* already closed */ }
    return true;
  }

  /** Flag the call for transfer, then close the stream so Passthru routes to Connect. */
  async transfer() {
    if (!this.callSid) return false;
    requestTransfer(this.callSid);
    try { this.ws.close(1000, 'transfer'); } catch { /* already closed */ }
    return true;
  }
}

module.exports = { ExotelTransport, consumeTransfer };
