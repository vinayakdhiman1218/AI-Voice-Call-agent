'use strict';

const FRAME_BYTES = 3200; // multiple of 320, as Exotel requires
const LEAD_MS = 250; // how far ahead of real time audio is handed to the carrier

/**
 * Paces raw PCM out to the telephony socket in real time, so a barge-in only
 * has a short tail of already-sent audio and the carrier never gets a burst
 * large enough to time out.
 */
class AudioPacer {
  #queue = [];
  #carry = null;
  #sendTimer = null;
  #drainTimer = null;
  #playoutEndsAt = 0;
  #stopped = false;

  constructor({ sampleRate, send, onDrained }) {
    this.bytesPerSec = sampleRate * 2;
    this.send = send;
    this.onDrained = onDrained;
  }

  /** True while audio is queued or still playing on the caller's side. */
  get speaking() {
    return this.#queue.length > 0 || Date.now() < this.#playoutEndsAt;
  }

  /** Milliseconds of audio already handed to the carrier but not yet heard. */
  get pendingMs() {
    return Math.max(0, this.#playoutEndsAt - Date.now());
  }

  write(pcm) {
    if (this.#stopped || !pcm?.length) return;
    const buf = this.#carry ? Buffer.concat([this.#carry, pcm]) : pcm;
    this.#carry = null;
    const usable = buf.length - (buf.length % 320);
    if (usable < buf.length) this.#carry = Buffer.from(buf.subarray(usable));
    for (let i = 0; i < usable; i += FRAME_BYTES) {
      this.#queue.push(Buffer.from(buf.subarray(i, Math.min(i + FRAME_BYTES, usable))));
    }
    this.#pump();
  }

  /** Flush any sub-frame remainder, padded with silence (end of an utterance). */
  end() {
    if (this.#stopped || !this.#carry?.length) return;
    const pad = 320 - (this.#carry.length % 320);
    this.#queue.push(Buffer.concat([this.#carry, Buffer.alloc(pad)]));
    this.#carry = null;
    this.#pump();
  }

  /** Drop everything not yet sent. Returns true if audio was actually discarded. */
  clear() {
    const had = this.#queue.length > 0 || this.pendingMs > 0;
    this.#queue.length = 0;
    this.#carry = null;
    clearTimeout(this.#sendTimer);
    clearTimeout(this.#drainTimer);
    this.#sendTimer = null;
    this.#drainTimer = null;
    this.#playoutEndsAt = 0;
    return had;
  }

  stop() {
    this.#stopped = true;
    this.clear();
  }

  #pump() {
    if (this.#stopped || this.#sendTimer) return;
    clearTimeout(this.#drainTimer);
    this.#drainTimer = null;

    const now = Date.now();
    if (this.#playoutEndsAt < now) this.#playoutEndsAt = now;

    while (this.#queue.length && this.#playoutEndsAt - Date.now() <= LEAD_MS) {
      const frame = this.#queue.shift();
      this.send(frame);
      this.#playoutEndsAt += (frame.length / this.bytesPerSec) * 1000;
    }

    if (this.#queue.length) {
      const wait = Math.max(10, this.#playoutEndsAt - Date.now() - LEAD_MS);
      this.#sendTimer = setTimeout(() => {
        this.#sendTimer = null;
        this.#pump();
      }, wait);
      return;
    }

    if (this.onDrained) {
      this.#drainTimer = setTimeout(() => {
        this.#drainTimer = null;
        if (!this.#stopped && !this.#queue.length) this.onDrained();
      }, this.pendingMs + 20);
    }
  }
}

module.exports = AudioPacer;
