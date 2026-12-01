'use strict';

/** Normalise Indian / international numbers to E.164 (+91XXXXXXXXXX). Returns '' if unusable. */
function toE164(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (raw.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  return `+${digits}`;
}

function isValidE164(n) {
  return /^\+[1-9]\d{7,14}$/.test(n);
}

/** +919876543210 → +91 98765 43210 for display. */
function pretty(n) {
  const m = /^\+91(\d{5})(\d{5})$/.exec(n || '');
  return m ? `+91 ${m[1]} ${m[2]}` : n || '';
}

module.exports = { toE164, isValidE164, pretty };
