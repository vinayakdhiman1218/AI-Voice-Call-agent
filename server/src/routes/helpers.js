'use strict';

/** Wrap an async handler so thrown/rejected errors reach the error middleware. */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const str = (v, max = 2000) => (v == null ? '' : String(v)).slice(0, max).trim();

module.exports = { asyncHandler, str };
