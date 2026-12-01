'use strict';
const fs = require('node:fs');
const path = require('node:path');

require('dotenv').config({ quiet: true });

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}
function float(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

const config = {
  nodeEnv,
  isProd,
  port: int(process.env.PORT, 3000),
  publicUrl: String(process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  logLevel: process.env.LOG_LEVEL || 'info',
  trustProxy: int(process.env.TRUST_PROXY, 0),

  auth: {
    jwtSecret: process.env.JWT_SECRET || '',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
    signupInviteCode: process.env.SIGNUP_INVITE_CODE || '',
  },

  seedDemo: process.env.SEED_DEMO !== 'false',

  db: {
    path: path.resolve(process.cwd(), process.env.SQLITE_PATH || './data/app.db'),
  },

  telephony: {
    streamToken: process.env.TELEPHONY_STREAM_TOKEN || '',
    sampleRate: int(process.env.TELEPHONY_SAMPLE_RATE, 8000),
  },

  sarvam: {
    apiKey: process.env.SARVAM_API_KEY || '',
    sttModel: process.env.SARVAM_STT_MODEL || 'saaras:v4',
    vadThreshold: float(process.env.SARVAM_VAD_THRESHOLD, 0.3),
    silenceMs: int(process.env.SARVAM_SILENCE_MS, 600),
    minSpeechMs: int(process.env.SARVAM_MIN_SPEECH_MS, 200),
  },

  llm: {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: process.env.LLM_MODEL || 'gpt-4o-mini',
  },

  google: {
    saJson: process.env.GOOGLE_SA_JSON || '',
    saKeyFile: process.env.GOOGLE_SA_KEY_FILE || '',
  },

  limits: {
    maxConcurrentCalls: int(process.env.MAX_CONCURRENT_CALLS, 25),
    maxCallDurationSec: int(process.env.MAX_CALL_DURATION_SEC, 600),
    uploadMaxBytes: int(process.env.UPLOAD_MAX_BYTES, 10 * 1024 * 1024),
  },
};

if (![8000, 16000].includes(config.telephony.sampleRate)) {
  throw new Error('TELEPHONY_SAMPLE_RATE must be 8000 or 16000');
}

if (!config.auth.jwtSecret) {
  if (isProd) throw new Error('JWT_SECRET is required when NODE_ENV=production');
  config.auth.jwtSecret = 'dev-only-insecure-secret';
}
if (isProd && !config.telephony.streamToken) {
  throw new Error('TELEPHONY_STREAM_TOKEN is required when NODE_ENV=production');
}

fs.mkdirSync(path.dirname(config.db.path), { recursive: true });

module.exports = config;
