'use strict';
const crypto = require('node:crypto');
const WebSocket = require('ws');
const config = require('../config');
const logger = require('../utils/logger');
const store = require('../store');
const { ExotelTransport } = require('./exotel');
const CallSession = require('../voice/session');

const STREAM_PATH = '/stream/exotel';
const START_TIMEOUT_MS = 10_000;

const live = new Map(); // key -> { session, ws }

function timingSafeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function attach(server) {
  const wss = new WebSocket.Server({ noServer: true, maxPayload: 256 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== STREAM_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (config.telephony.streamToken) {
      const provided = url.searchParams.get('token') || '';
      if (!timingSafeEqual(provided, config.telephony.streamToken)) {
        logger.warn('stream auth rejected', { ip: req.socket.remoteAddress });
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    if (live.size >= config.limits.maxConcurrentCalls) {
      logger.warn('stream rejected: at capacity', { live: live.size });
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const declaredRate = Number.parseInt(url.searchParams.get('sample-rate') || '', 10);
    if (Number.isFinite(declaredRate) && declaredRate !== config.telephony.sampleRate) {
      logger.warn('sample-rate mismatch', { declaredRate, expected: config.telephony.sampleRate });
    }

    wss.handleUpgrade(req, socket, head, (ws) => handleConnection(ws, req));
  });

  logger.info('telephony stream ready', { path: STREAM_PATH, sampleRate: config.telephony.sampleRate });
}

function handleConnection(ws, req) {
  const connId = crypto.randomUUID().slice(0, 8);
  const log = logger.child({ conn: connId });
  const transport = new ExotelTransport(ws, { log });
  let session = null;
  let key = null;
  let closed = false;

  log.info('stream connected', { ip: req.socket.remoteAddress });

  // Exotel must send `start` promptly; otherwise drop the socket.
  const startTimer = setTimeout(() => {
    if (!session) {
      log.warn('no start frame; closing');
      try { ws.close(1002, 'start frame missing'); } catch { /* ignore */ }
    }
  }, START_TIMEOUT_MS);

  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 25_000);

  ws.on('message', (raw) => {
    const evt = transport.handleFrame(raw);
    if (!evt) return;

    switch (evt.type) {
      case 'start': {
        clearTimeout(startTimer);
        if (session) return;
        const started = startSession(evt, transport, log);
        if (!started) {
          try { ws.close(1011, 'no agent for number'); } catch { /* ignore */ }
          return;
        }
        session = started;
        key = evt.streamSid || evt.callSid || connId;
        live.set(key, { session, ws });
        session.start().catch((err) => log.error('session start failed', { err: err.message }));
        break;
      }
      case 'audio':
        session?.onAudio(evt.pcm);
        break;
      case 'dtmf':
        session?.onDtmf(evt.digit);
        break;
      case 'stop':
        log.info('stream stop', { reason: evt.reason });
        finish(evt.reason === 'callended' ? 'completed' : 'completed');
        break;
      default:
        break;
    }
  });

  ws.on('error', (err) => log.warn('stream error', { err: err.message }));
  ws.on('close', (code) => {
    log.info('stream closed', { code });
    finish('completed');
  });

  function finish(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(startTimer);
    clearInterval(heartbeat);
    if (key) live.delete(key);
    session?.close(reason).catch((err) => log.error('session close failed', { err: err.message }));
  }
}

function startSession(evt, transport, log) {
  const mapping = evt.to ? store.numbers.resolve(evt.to) : null;
  if (!mapping) {
    log.warn('inbound call for unmapped number', { to: evt.to });
    return null;
  }
  const tenant = store.tenants.byId(mapping.tenant_id);
  if (!tenant || tenant.status !== 'active') {
    log.warn('tenant inactive', { tenant: mapping.tenant_id });
    return null;
  }
  const agent = (mapping.agent_id && store.agents.byId(mapping.agent_id)) || store.agents.firstForTenant(tenant.id);
  if (!agent || !agent.is_active) {
    log.warn('no active agent', { tenant: tenant.slug });
    return null;
  }
  if (!mapping.verified_at) store.numbers.markVerified(mapping.id);

  return new CallSession({
    transport,
    tenant,
    agent,
    callSid: evt.callSid,
    streamSid: evt.streamSid,
    from: evt.from,
    to: evt.to,
    provider: 'exotel',
  });
}

const liveCount = () => live.size;

async function shutdown() {
  const entries = [...live.values()];
  live.clear();
  await Promise.all(
    entries.map(async ({ session, ws }) => {
      await session.close('interrupted').catch(() => {});
      try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ }
    })
  );
}

module.exports = { attach, liveCount, shutdown, STREAM_PATH };
