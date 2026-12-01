'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const store = require('../store');
const { sign, authenticate } = require('../middleware/auth');
const { asyncHandler, str } = require('./helpers');
const { badRequest, conflict, unauthorized } = require('../utils/errors');

const router = express.Router();

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'rate_limited', message: 'Too many attempts. Try again in a few minutes.' } },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function slugify(name) {
  return str(name, 60)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'workspace';
}

function uniqueSlug(base) {
  let slug = base;
  let n = 1;
  while (store.tenants.bySlug(slug)) slug = `${base}-${++n}`;
  return slug;
}

function session(user, tenant) {
  const agent = store.agents.firstForTenant(tenant.id);
  return {
    token: sign(user),
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
    tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name },
    agentId: agent?.id || null,
  };
}

router.post(
  '/signup',
  limiter,
  asyncHandler(async (req, res) => {
    const companyName = str(req.body?.companyName, 120);
    const email = str(req.body?.email, 160).toLowerCase();
    const password = str(req.body?.password, 200);
    const name = str(req.body?.name, 120);
    const inviteCode = str(req.body?.inviteCode, 100);

    if (!companyName) throw badRequest('Company name is required');
    if (!EMAIL_RE.test(email)) throw badRequest('Enter a valid email address');
    if (password.length < 8) throw badRequest('Password must be at least 8 characters');
    if (config.auth.signupInviteCode && inviteCode !== config.auth.signupInviteCode) {
      throw badRequest('Invalid invite code');
    }
    if (store.users.byEmail(email)) throw conflict('An account with this email already exists');

    const tenant = store.tenants.create({ slug: uniqueSlug(slugify(companyName)), name: companyName });
    const user = store.users.create({
      tenantId: tenant.id,
      email,
      passwordHash: bcrypt.hashSync(password, 10),
      name,
      role: 'owner',
    });
    store.agents.create({
      tenantId: tenant.id,
      companyName,
      name: 'Assistant',
      greeting: '',
    });

    res.status(201).json(session(user, tenant));
  })
);

router.post(
  '/login',
  limiter,
  asyncHandler(async (req, res) => {
    const email = str(req.body?.email, 160).toLowerCase();
    const password = str(req.body?.password, 200);
    const user = store.users.byEmail(email);
    // Always run a hash comparison so timing does not reveal whether the email exists.
    const hash = user?.password_hash || '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidinv';
    const ok = bcrypt.compareSync(password, hash);
    if (!user || !ok) throw unauthorized('Email or password is incorrect');
    const tenant = store.tenants.byId(user.tenant_id);
    res.json(session(user, tenant));
  })
);

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    res.json({
      user: { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role },
      tenant: { id: req.tenant.id, slug: req.tenant.slug, name: req.tenant.name },
      team: store.users.listByTenant(req.tenant.id),
    });
  })
);

router.post(
  '/password',
  authenticate,
  asyncHandler(async (req, res) => {
    const current = str(req.body?.currentPassword, 200);
    const next = str(req.body?.newPassword, 200);
    if (next.length < 8) throw badRequest('New password must be at least 8 characters');
    if (!bcrypt.compareSync(current, req.user.password_hash)) throw badRequest('Current password is incorrect');
    store.db
      .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(bcrypt.hashSync(next, 10), req.user.id);
    res.json({ ok: true });
  })
);

module.exports = router;
