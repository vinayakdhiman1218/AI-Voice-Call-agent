'use strict';
const jwt = require('jsonwebtoken');
const config = require('../config');
const store = require('../store');
const { unauthorized, forbidden } = require('../utils/errors');

function sign(user) {
  return jwt.sign(
    { sub: user.id, tid: user.tenant_id, role: user.role },
    config.auth.jwtSecret,
    { expiresIn: config.auth.jwtExpiresIn }
  );
}

function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return next(unauthorized());

  let payload;
  try {
    payload = jwt.verify(token, config.auth.jwtSecret);
  } catch {
    return next(unauthorized('Session expired, please sign in again'));
  }

  const user = store.users.byId(payload.sub);
  if (!user) return next(unauthorized());
  const tenant = store.tenants.byId(user.tenant_id);
  if (!tenant || tenant.status !== 'active') return next(forbidden('Workspace is not active'));

  req.user = user;
  req.tenant = tenant;
  next();
}

module.exports = { sign, authenticate };