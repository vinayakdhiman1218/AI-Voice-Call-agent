'use strict';

// Splits streamed LLM text into speakable segments as early as possible
// without cutting mid-phrase, and keeps control tags like [END_CALL] out of speech.
const HARD = /[.!?।॥\n]/;
const SOFT = /[,;:—–]/;

class SentenceChunker {
  #buf = '';
  #emitted = 0;

  constructor(onSegment, { firstMin = 18, min = 30, softMax = 90 } = {}) {
    this.onSegment = onSegment;
    this.firstMin = firstMin;
    this.min = min;
    this.softMax = softMax;
  }

  push(delta) {
    this.#buf += delta;
    this.#drain(false);
  }

  flush() {
    this.#drain(true);
  }

  #drain(final) {
    for (;;) {
      // Hold back anything from an unclosed '[' — it may be a control tag.
      const open = this.#buf.lastIndexOf('[');
      const close = this.#buf.lastIndexOf(']');
      const holdFrom = open > close ? open : -1;
      const usable = holdFrom >= 0 ? this.#buf.slice(0, holdFrom) : this.#buf;

      const cut = this.#findCut(usable, final && holdFrom < 0);
      if (cut <= 0) break;
      const piece = clean(usable.slice(0, cut));
      this.#buf = this.#buf.slice(cut);
      if (piece) {
        this.#emitted += 1;
        this.onSegment(piece);
      }
    }
    if (final) {
      const rest = clean(this.#buf);
      this.#buf = '';
      if (rest) {
        this.#emitted += 1;
        this.onSegment(rest);
      }
    }
  }

  #findCut(text, final) {
    const min = this.#emitted === 0 ? this.firstMin : this.min;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (HARD.test(ch) && i + 1 >= min) {
        // Skip decimals like "12.5" and abbreviations followed by no space.
        if (ch === '.' && /\d/.test(text[i - 1] || '') && /\d/.test(text[i + 1] || '')) continue;
        if (i + 1 < text.length || final) return i + 1;
      }
    }
    if (text.length >= this.softMax) {
      for (let i = text.length - 1; i >= this.min; i -= 1) {
        if (SOFT.test(text[i])) return i + 1;
      }
      const space = text.lastIndexOf(' ', this.softMax);
      if (space > this.min) return space + 1;
    }
    return final && text.trim() ? text.length : 0;
  }
}

function clean(s) {
  return String(s)
    .replace(/\[(TRANSFER|END_CALL)\]/g, '')
    .replace(/[*_#`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = SentenceChunker;
