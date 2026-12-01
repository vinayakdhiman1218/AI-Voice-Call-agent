'use strict';
const config = require('../config');
const { ttsLanguageCode } = require('./language');

const ENDPOINT = `${process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai'}/text-to-speech/stream`;

/** Strip a WAV header if the service ever returns one. */
function stripWavHeader(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return buf;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') return buf.subarray(offset + 8);
    offset += 8 + size + (size % 2);
  }
  return buf.subarray(44);
}

/**
 * Stream speech for `text` as raw 16-bit mono PCM at `sampleRate`.
 * Yields Buffers as they arrive. Throws on HTTP errors; stops quietly when `signal` aborts.
 */
async function* synthesize(text, { lang, voice, pace = 1, sampleRate, signal }) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    signal,
    headers: {
      'api-subscription-key': config.sarvam.apiKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      text: text.slice(0, 3500),
      language_code: ttsLanguageCode(lang),
      model: 'bulbul:v4-flash',
      speaker: voice,
      pace,
      speech_sample_rate: sampleRate,
      output_audio_codec: 'linear16',
      enable_preprocessing: true,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Sarvam TTS ${res.status}: ${body.slice(0, 300)}`);
  }

  let first = true;
  let carry = null; // keep sample alignment (2 bytes per sample)
  for await (const part of res.body) {
    let chunk = Buffer.from(part);
    if (first) {
      chunk = stripWavHeader(chunk);
      first = false;
    }
    if (carry) {
      chunk = Buffer.concat([carry, chunk]);
      carry = null;
    }
    if (chunk.length % 2) {
      carry = chunk.subarray(chunk.length - 1);
      chunk = chunk.subarray(0, chunk.length - 1);
    }
    if (chunk.length) yield chunk;
  }
}

/** Approximate characters billed for usage tracking. */
const billedChars = (text) => String(text || '').length;

module.exports = { synthesize, billedChars, stripWavHeader };
