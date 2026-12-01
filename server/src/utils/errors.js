'use strict';

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message || code);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

const badRequest = (msg, details) => new AppError(400, 'bad_request', msg, details);
const unauthorized = (msg = 'Not signed in') => new AppError(401, 'unauthorized', msg);
const forbidden = (msg = 'Not allowed') => new AppError(403, 'forbidden', msg);
const notFound = (msg = 'Not found') => new AppError(404, 'not_found', msg);
const conflict = (msg) => new AppError(409, 'conflict', msg);
const upstream = (msg, details) => new AppError(502, 'upstream_error', msg, details);

module.exports = { AppError, badRequest, unauthorized, forbidden, notFound, conflict, upstream };
