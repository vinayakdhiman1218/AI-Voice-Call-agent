'use strict';
const express = require('express');
const logger = require('../utils/logger');
const { consumeTransfer } = require('../telephony/exotel');

const router = express.Router();

/**
 * Exotel Passthru applet, placed right after the Voicebot applet.
 * 200 → "transfer" branch (Connect applet to the escalation number)
 * 302 → "default" branch (Hangup)
 */
router.get('/exotel/after-stream', (req, res) => {
  const callSid = String(req.query.CallSid || '');
  const transfer = callSid && consumeTransfer(callSid);
  logger.info('exotel passthru', { callSid, transfer, status: req.query['Stream[Status]'] });
  if (transfer) return res.status(200).send('transfer');
  return res.redirect(302, '/telephony/exotel/after-stream/hangup');
});

router.get('/exotel/after-stream/hangup', (req, res) => res.status(200).send('ok'));

module.exports = router;
