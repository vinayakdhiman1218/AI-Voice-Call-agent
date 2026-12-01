'use strict';
const store = require('../store');

const CACHE_TTL_MS = 60_000;
const MAX_CONTEXT_CHARS = 5000;
const cache = new Map(); // tenantId -> { at, rows: [{ source, row, haystack }] }

// Spoken / Hindi / Punjabi words → canonical English tokens used in travel data.
const SYNONYMS = {
  'गोवा': 'goa', 'मनाली': 'manali', 'शिमला': 'shimla', 'केरल': 'kerala', 'दुबई': 'dubai',
  'थाईलैंड': 'thailand', 'सिंगापुर': 'singapore', 'कश्मीर': 'kashmir', 'लद्दाख': 'ladakh',
  'राजस्थान': 'rajasthan', 'जयपुर': 'jaipur', 'उदयपुर': 'udaipur', 'बाली': 'bali',
  'मालदीव': 'maldives', 'नेपाल': 'nepal', 'भूटान': 'bhutan', 'अंडमान': 'andaman',
  'ਗੋਆ': 'goa', 'ਮਨਾਲੀ': 'manali', 'ਸ਼ਿਮਲਾ': 'shimla', 'ਦੁਬਈ': 'dubai', 'ਕਸ਼ਮੀਰ': 'kashmir',
  'कीमत': 'price', 'दाम': 'price', 'रेट': 'price', 'कितने': 'price', 'कितना': 'price', 'पैसे': 'price',
  'ਕੀਮਤ': 'price', 'ਕਿੰਨੇ': 'price', 'ਰੇਟ': 'price',
  kitne: 'price', kitna: 'price', rate: 'price', cost: 'price', daam: 'price', keemat: 'price',
  charges: 'price', fare: 'price', budget: 'price',
  'होटल': 'hotel', 'ਹੋਟਲ': 'hotel', 'रुकना': 'hotel', 'stay': 'hotel',
  'फ्लाइट': 'flight', 'ਫਲਾਈਟ': 'flight', 'plane': 'flight', 'jahaz': 'flight',
  'ट्रेन': 'train', 'बस': 'bus', 'कैब': 'cab', 'taxi': 'cab', 'gaadi': 'cab',
  'पैकेज': 'package', 'ਪੈਕੇਜ': 'package', 'tour': 'package', 'trip': 'package',
  'दिन': 'days', 'रात': 'nights', din: 'days', raat: 'nights',
  'वीज़ा': 'visa', 'वीजा': 'visa', 'ਵੀਜ਼ਾ': 'visa',
  'हनीमून': 'honeymoon', 'परिवार': 'family', 'फैमिली': 'family',
  'कैंसिल': 'cancellation', 'रद्द': 'cancellation', cancel: 'cancellation', refund: 'cancellation',
};

const STOP = new Set([
  'the', 'a', 'an', 'is', 'are', 'to', 'for', 'of', 'in', 'on', 'and', 'or', 'me', 'my', 'i', 'you',
  'what', 'how', 'can', 'do', 'please', 'tell', 'about', 'hai', 'hain', 'ka', 'ki', 'ke', 'ko', 'se',
  'mein', 'main', 'kya', 'aap', 'mujhe', 'ji', 'bhi', 'aur', 'toh', 'na', 'ho', 'है', 'का', 'की', 'के',
  'को', 'से', 'में', 'क्या', 'आप', 'मुझे', 'जी', 'और', 'हैं', 'ਹੈ', 'ਦਾ', 'ਦੀ', 'ਦੇ', 'ਨੂੰ', 'ਕੀ',
]);

function tokenize(text) {
  const raw = String(text || '')
    .toLowerCase()
    .normalize('NFC')
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((t) => t && t.length > 1 && !STOP.has(t));
  const out = new Set();
  for (const t of raw) {
    out.add(t);
    if (SYNONYMS[t]) out.add(SYNONYMS[t]);
  }
  return [...out];
}

function rowToLine(row) {
  return Object.entries(row)
    .filter(([k, v]) => !k.startsWith('_') && v !== '' && v != null)
    .map(([k, v]) => `${k}: ${String(v).replace(/\s+/g, ' ').trim()}`)
    .join(' | ');
}

function load(tenantId) {
  const hit = cache.get(tenantId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.rows;
  const rows = [];
  for (const src of store.sources.rowsForTenant(tenantId)) {
    let list = [];
    try { list = JSON.parse(src.rows_json || '[]'); } catch { list = []; }
    for (const row of list) {
      const line = rowToLine(row);
      if (line) rows.push({ source: src.name, line, haystack: line.toLowerCase() });
    }
  }
  cache.set(tenantId, { at: Date.now(), rows });
  return rows;
}

function invalidate(tenantId) {
  cache.delete(tenantId);
}

/**
 * Build the BUSINESS DATA block for the prompt.
 * Small catalogs are sent whole (best accuracy); larger ones are ranked against the query.
 */
function buildContext({ tenantId, knowledge, query, history = [] }) {
  const rows = load(tenantId);
  const parts = [];
  if (knowledge && knowledge.trim()) parts.push(`ABOUT / POLICIES:\n${knowledge.trim().slice(0, 2500)}`);

  if (rows.length) {
    const total = rows.reduce((n, r) => n + r.line.length + 3, 0);
    let chosen;
    if (total <= MAX_CONTEXT_CHARS) {
      chosen = rows;
    } else {
      // Use the current question plus the last caller turn so follow-ups ("aur hotel?") keep context.
      const recent = history.filter((h) => h.role === 'user').slice(-1).map((h) => h.content).join(' ');
      const tokens = tokenize(`${query} ${recent}`);
      const scored = rows
        .map((r) => {
          let score = 0;
          for (const t of tokens) if (r.haystack.includes(t)) score += t.length > 3 ? 2 : 1;
          return { r, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);
      chosen = [];
      let used = 0;
      for (const { r } of scored) {
        if (used + r.line.length > MAX_CONTEXT_CHARS) break;
        chosen.push(r);
        used += r.line.length + 3;
      }
      if (!chosen.length) chosen = rows.slice(0, 12);
    }
    parts.push(`CATALOG (${chosen.length} of ${rows.length} rows):\n${chosen.map((r) => `- ${r.line}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

/** Short words worth biasing the STT toward (destinations, package names). */
function keyterms(tenantId, extra = []) {
  const terms = new Set(extra.filter(Boolean));
  for (const r of load(tenantId)) {
    for (const piece of r.line.split('|')) {
      const [k, v] = piece.split(':').map((s) => s && s.trim());
      if (!v || v.length > 40) continue;
      if (/^(destination|package|place|city|hotel|name|tour)/i.test(k || '')) terms.add(v);
    }
    if (terms.size >= 50) break;
  }
  return [...terms].slice(0, 50);
}

module.exports = { buildContext, keyterms, invalidate, tokenize };
