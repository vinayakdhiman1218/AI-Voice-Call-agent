'use strict';
const config = require('../config');

const FIRST_TOKEN_TIMEOUT_MS = 6000;

function headers() {
  return {
    authorization: `Bearer ${config.llm.apiKey}`,
    'content-type': 'application/json',
  };
}

/**
 * Stream a chat completion. Calls onToken(delta) per chunk and resolves with
 * { text, usage }. Rejects with AbortError when `signal` aborts.
 */
async function streamChat({ messages, signal, onToken, temperature = 0.5, maxTokens = 160 }) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('LLM first-token timeout')), FIRST_TOKEN_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;

  let res;
  try {
    res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: combined,
      headers: headers(),
      body: JSON.stringify({
        model: config.llm.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }

  if (!res.ok) {
    clearTimeout(timer);
    const body = await res.text().catch(() => '');
    throw new Error(`LLM ${res.status}: ${body.slice(0, 300)}`);
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let usage = null;
  let gotFirst = false;

  try {
    for await (const part of res.body) {
      buffer += decoder.decode(part, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json.usage) usage = json.usage;
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) {
          if (!gotFirst) {
            gotFirst = true;
            clearTimeout(timer);
          }
          text += delta;
          onToken?.(delta);
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return { text, usage };
}

/** Non-streaming JSON completion. Returns parsed object or null. */
async function jsonChat({ messages, maxTokens = 400 }) {
  const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: headers(),
    body: JSON.stringify({
      model: config.llm.model,
      messages,
      temperature: 0,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LLM ${res.status}: ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content || '';
  try {
    return { data: JSON.parse(content), usage: json.usage || null };
  } catch {
    return { data: null, usage: json.usage || null };
  }
}

module.exports = { streamChat, jsonChat };
