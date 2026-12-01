'use strict';
// Env must be set before the app modules read config.
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.SQLITE_PATH = `./data/test-${process.pid}.db`;
process.env.JWT_SECRET = 'test-secret-value-for-integration';
process.env.TELEPHONY_STREAM_TOKEN = 'test-stream-token';
process.env.TELEPHONY_SAMPLE_RATE = '8000';
process.env.SARVAM_API_KEY = 'test-sarvam-key';
process.env.OPENAI_API_KEY = 'test-openai-key';
process.env.SEED_DEMO = 'false';
process.env.LOG_LEVEL = 'error';
process.env.MAX_CALL_DURATION_SEC = '30';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

// ── fake Sarvam + OpenAI ──────────────────────────────────────────────────
const sttSockets = [];
let llmReply = 'Goa package chaar din ka hai, price twelve thousand nine ninety nine per person.';
let ttsCalls = [];

const upstream = http.createServer((req, res) => {
  if (req.url.startsWith('/text-to-speech/stream')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      ttsCalls.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      // 200 ms of silence at 8 kHz, in two chunks.
      res.write(Buffer.alloc(1600));
      res.end(Buffer.alloc(1600));
    });
    return;
  }
  if (req.url.startsWith('/v1/chat/completions')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      if (payload.response_format) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            summary: 'Caller asked about the Goa package.',
            is_lead: true,
            lead: { name: 'Vinayak', destination: 'Goa', travel_dates: 'next month', pax: '2', budget: '30000', notes: 'wants beach hotel' },
          }) } }],
          usage: { total_tokens: 40 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const word of llmReply.split(' ')) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word + ' ' } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { total_tokens: 55 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.writeHead(404).end();
});

const sttServer = new WebSocketServer({ noServer: true });
upstream.on('upgrade', (req, socket, head) => {
  sttServer.handleUpgrade(req, socket, head, (ws) => {
    ws.audioFrames = 0;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.event === 'audio_input') ws.audioFrames += 1;
    });
    sttSockets.push(ws);
    ws.send(JSON.stringify({ event: 'session.begin' }));
  });
});

// ── app under test ────────────────────────────────────────────────────────
let app;
let server;
let baseUrl;
let store;
let token;

test.before(async () => {
  await new Promise((r) => upstream.listen(0, r));
  const up = `http://127.0.0.1:${upstream.address().port}`;
  process.env.SARVAM_BASE_URL = up;
  process.env.OPENAI_BASE_URL = `${up}/v1`;

  ({ app, server } = require('../src/index'));
  store = require('../src/store');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  upstream.close();
  sttServer.close();
  for (const ws of sttSockets) { try { ws.close(); } catch { /* ignore */ } }
  await new Promise((r) => setTimeout(r, 200));
  const dbPath = path.resolve(process.cwd(), process.env.SQLITE_PATH);
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
  }
});

const api = (p, opts = {}) =>
  fetch(baseUrl + p, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...opts.headers,
    },
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await sleep(25);
  }
}

// ── tests ─────────────────────────────────────────────────────────────────
test('signup creates a workspace with an agent', async () => {
  const res = await api('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      companyName: 'Swan Travels',
      email: 'owner@swan.test',
      password: 'supersecret1',
      name: 'Owner',
    }),
  });
  assert.equal(res.status, 201);
  const json = await res.json();
  token = json.token;
  assert.equal(json.tenant.slug, 'swan-travels');
  assert.ok(json.agentId);
});

test('duplicate email is rejected', async () => {
  const res = await api('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ companyName: 'Other', email: 'owner@swan.test', password: 'supersecret1' }),
  });
  assert.equal(res.status, 409);
});

test('weak password is rejected', async () => {
  const res = await api('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ companyName: 'Other', email: 'new@swan.test', password: 'short' }),
  });
  assert.equal(res.status, 400);
});

test('protected routes need a token', async () => {
  const res = await fetch(baseUrl + '/api/agent');
  assert.equal(res.status, 401);
});

test('agent settings save and come back', async () => {
  const res = await api('/api/agent', {
    method: 'PUT',
    body: JSON.stringify({
      name: 'Swan Assistant',
      greeting: 'Namaste! Swan Travels. Main Swan Assistant hoon.',
      languageMode: 'auto',
      escalationNumber: '09876543210',
      instructions: 'Never offer discounts.',
      pace: 1.1,
      silencePromptSec: 5,
    }),
  });
  assert.equal(res.status, 200);
  const { agent } = await res.json();
  assert.equal(agent.name, 'Swan Assistant');
  assert.equal(agent.escalationNumber, '+919876543210');
  assert.equal(agent.pace, 1.1);
});

test('invalid escalation number is rejected', async () => {
  const res = await api('/api/agent', { method: 'PUT', body: JSON.stringify({ escalationNumber: '12' }) });
  assert.equal(res.status, 400);
});

test('csv upload becomes searchable catalog rows', async () => {
  const csv = [
    'Package,Destination,Duration,Price,Hotel',
    'Goa Beach Escape,Goa,4 days 3 nights,Rs 12999 per person,Calangute 3-star',
    'Manali Hills,Manali,5 days 4 nights,Rs 14499 per person,Mall Road 3-star',
  ].join('\n');
  const form = new FormData();
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'packages.csv');
  const res = await fetch(baseUrl + '/api/sources/upload', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.source.rowCount, 2);
  assert.equal(json.preview[0].Destination, 'Goa');
});

test('rubbish upload is rejected cleanly', async () => {
  const form = new FormData();
  form.append('file', new Blob(['not a spreadsheet'], { type: 'text/plain' }), 'notes.txt');
  const res = await fetch(baseUrl + '/api/sources/upload', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(res.status, 400);
});

test('a phone number can be connected once', async () => {
  const ok = await api('/api/numbers', { method: 'POST', body: JSON.stringify({ e164: '08047123456', label: 'ExoPhone' }) });
  assert.equal(ok.status, 201);
  const dupe = await api('/api/numbers', { method: 'POST', body: JSON.stringify({ e164: '+918047123456' }) });
  assert.equal(dupe.status, 400);
});

// ── live call over the websocket ──────────────────────────────────────────
function streamUrl(token_ = 'test-stream-token') {
  return `ws://127.0.0.1:${server.address().port}/stream/exotel?sample-rate=8000&token=${token_}`;
}

function openStream() {
  const ws = new WebSocket(streamUrl());
  ws.frames = [];
  ws.on('message', (raw) => ws.frames.push(JSON.parse(raw.toString())));
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function startFrame(ws, { from = '09812345678', to = '08047123456' } = {}) {
  ws.send(JSON.stringify({ event: 'connected' }));
  ws.send(JSON.stringify({
    event: 'start',
    stream_sid: 'stream-' + Math.random().toString(36).slice(2, 8),
    start: {
      stream_sid: 'stream-x',
      call_sid: 'call-' + Math.random().toString(36).slice(2, 8),
      account_sid: 'acct',
      from,
      to,
      media_format: { encoding: 'raw/slin', sample_rate: '8000' },
    },
  }));
}

test('stream rejects a bad token', async () => {
  const ws = new WebSocket(streamUrl('wrong-token'));
  const err = await new Promise((resolve) => {
    ws.once('error', resolve);
    ws.once('open', () => resolve(null));
  });
  assert.ok(err, 'expected the handshake to fail');
});

test('call with an unmapped number is closed', async () => {
  const ws = await openStream();
  startFrame(ws, { to: '09999999999' });
  const code = await new Promise((resolve) => ws.once('close', resolve));
  assert.equal(code, 1011);
});

test('full call: greeting, answer, barge-in, lead capture', async () => {
  ttsCalls = [];
  const before = sttSockets.length;
  const ws = await openStream();
  startFrame(ws);

  const stt = await waitFor(() => sttSockets[before]);

  // Greeting is synthesized and paced back as media frames.
  await waitFor(() => ws.frames.some((f) => f.event === 'media'));
  const greetingFrame = ws.frames.find((f) => f.event === 'media');
  assert.ok(greetingFrame.stream_sid, 'media frames must carry stream_sid');
  assert.equal(Buffer.from(greetingFrame.media.payload, 'base64').length % 320, 0);
  assert.ok(ttsCalls[0].text.includes('Swan Assistant'));
  assert.equal(ttsCalls[0].speech_sample_rate, 8000);
  assert.equal(ttsCalls[0].output_audio_codec, 'linear16');

  // Caller audio reaches Sarvam.
  ws.send(JSON.stringify({
    event: 'media',
    stream_sid: 'stream-x',
    media: { payload: Buffer.alloc(1600).toString('base64') },
  }));
  await waitFor(() => stt.audioFrames > 0);

  // Caller asks a question in Hinglish.
  ttsCalls = [];
  stt.send(JSON.stringify({ event: 'transcript.final', text: 'Goa ka package kitne ka hai', language: 'hi-IN' }));
  await waitFor(() => ttsCalls.length > 0);
  assert.equal(ttsCalls[0].language_code, 'hi-IN');
  assert.ok(/enhi|hi_/.test(ttsCalls[0].speaker), `expected a Hindi/Hinglish voice, got ${ttsCalls[0].speaker}`);

  // Barge-in: caller starts talking while the agent is speaking.
  const framesBefore = ws.frames.length;
  stt.send(JSON.stringify({ event: 'vad.speech_start' }));
  await waitFor(() => ws.frames.some((f) => f.event === 'clear'));
  await sleep(150);
  const mediaAfterClear = ws.frames
    .slice(framesBefore)
    .filter((f) => f.event === 'media').length;
  assert.ok(mediaAfterClear < 20, 'audio should stop flowing after a barge-in');

  // Caller gives booking details, then the call ends.
  ttsCalls = [];
  stt.send(JSON.stringify({ event: 'transcript.final', text: 'Mera naam Vinayak hai, do log, next month', language: 'hi-IN' }));
  await waitFor(() => ttsCalls.length > 0);

  ws.send(JSON.stringify({ event: 'stop', stream_sid: 'stream-x', stop: { reason: 'callended' } }));
  ws.close();

  // Call row is written with a transcript, and the lead is extracted.
  const call = await waitFor(async () => {
    const res = await api('/api/calls');
    const { calls } = await res.json();
    const c = calls.find((x) => x.status === 'completed' && x.turns >= 2);
    return c || null;
  });
  assert.equal(call.from, '+919812345678');
  assert.ok(call.turns >= 2);

  const detail = await (await api(`/api/calls/${call.id}`)).json();
  assert.ok(detail.call.transcript.length >= 3);
  assert.equal(detail.call.transcript[0].role, 'agent');

  const lead = await waitFor(async () => {
    const { leads } = await (await api('/api/leads')).json();
    return leads[0] || null;
  });
  assert.equal(lead.destination, 'Goa');
  assert.equal(lead.phone, '+919812345678');
  assert.equal(lead.name, 'Vinayak');
});

test('silence prompt fires, then the agent says goodbye', async () => {
  await api('/api/agent', { method: 'PUT', body: JSON.stringify({ silencePromptSec: 1 }) });
  ttsCalls = [];
  const before = sttSockets.length;
  const ws = await openStream();
  startFrame(ws);
  await waitFor(() => sttSockets[before]);

  const spoken = await waitFor(() => {
    const texts = ttsCalls.map((c) => c.text).join(' ');
    return /line par|still there/i.test(texts) ? texts : null;
  }, 6000);
  assert.ok(spoken);

  const closed = await waitFor(() => (ws.readyState === WebSocket.CLOSED ? true : null), 8000);
  assert.ok(closed, 'agent should hang up after repeated silence');
  await api('/api/agent', { method: 'PUT', body: JSON.stringify({ silencePromptSec: 8 }) });
});

test('overview reflects the calls that happened', async () => {
  const { stats } = await (await api('/api/overview')).json();
  assert.ok(stats.total >= 2);
  assert.ok(stats.leads >= 1);
  assert.equal(stats.liveNow, 0);
});

test('health endpoint reports configured upstreams', async () => {
  const json = await (await fetch(baseUrl + '/health')).json();
  assert.equal(json.ok, true);
  assert.equal(json.speech, 'configured');
  assert.equal(json.llm, 'configured');
});

test('tenants cannot see each other data', async () => {
  const other = await (await api('/api/auth/signup', {
    method: 'POST',
    headers: { authorization: '' },
    body: JSON.stringify({ companyName: 'Rival Tours', email: 'rival@test.test', password: 'supersecret1' }),
  })).json();

  const res = await fetch(baseUrl + '/api/calls', { headers: { authorization: `Bearer ${other.token}` } });
  const { calls } = await res.json();
  assert.equal(calls.length, 0);

  const { leads } = await (await fetch(baseUrl + '/api/leads', {
    headers: { authorization: `Bearer ${other.token}` },
  })).json();
  assert.equal(leads.length, 0);
});
