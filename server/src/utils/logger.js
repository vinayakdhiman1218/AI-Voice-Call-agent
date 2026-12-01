'use strict';
const config = require('../config');

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level, msg, meta) {
  if ((LEVELS[level] ?? 2) > threshold) return;
  const line = { t: new Date().toISOString(), level, msg };
  if (meta && typeof meta === 'object') Object.assign(line, meta);
  const text = config.isProd ? JSON.stringify(line) : format(line);
  if (level === 'error') process.stderr.write(text + '\n');
  else process.stdout.write(text + '\n');
}

function format({ t, level, msg, ...rest }) {
  const tag = level.toUpperCase().padEnd(5);
  const extra = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
  return `${t.slice(11, 23)} ${tag} ${msg}${extra}`;
}

const logger = {
  error: (msg, meta) => emit('error', msg, meta),
  warn: (msg, meta) => emit('warn', msg, meta),
  info: (msg, meta) => emit('info', msg, meta),
  debug: (msg, meta) => emit('debug', msg, meta),
  child(bindings) {
    return {
      error: (msg, meta) => emit('error', msg, { ...bindings, ...meta }),
      warn: (msg, meta) => emit('warn', msg, { ...bindings, ...meta }),
      info: (msg, meta) => emit('info', msg, { ...bindings, ...meta }),
      debug: (msg, meta) => emit('debug', msg, { ...bindings, ...meta }),
      child: (more) => logger.child({ ...bindings, ...more }),
    };
  },
};

module.exports = logger;
