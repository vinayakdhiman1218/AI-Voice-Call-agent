'use strict';
const fs = require('node:fs');
const config = require('../config');
const { badRequest, upstream } = require('../utils/errors');
const { fromValues } = require('./spreadsheet');

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
let clientPromise = null;

function credentials() {
  if (config.google.saJson) {
    try { return JSON.parse(config.google.saJson); } catch {
      throw new Error('GOOGLE_SA_JSON is not valid JSON');
    }
  }
  if (config.google.saKeyFile) {
    return JSON.parse(fs.readFileSync(config.google.saKeyFile, 'utf8'));
  }
  return null;
}

function serviceAccountEmail() {
  try { return credentials()?.client_email || null; } catch { return null; }
}

async function authClient() {
  if (!clientPromise) {
    const creds = credentials();
    if (!creds) return null;
    const { GoogleAuth } = require('google-auth-library');
    clientPromise = new GoogleAuth({ credentials: creds, scopes: [SCOPE] }).getClient();
  }
  return clientPromise;
}

function parseSheetUrl(url) {
  const id = /\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/.exec(String(url || ''))?.[1];
  if (!id) throw badRequest('Paste the full Google Sheets link (it contains /spreadsheets/d/…).');
  const gid = /[#&?]gid=(\d+)/.exec(String(url))?.[1] || null;
  return { id, gid };
}

/**
 * Fetch rows from a Google Sheet. Uses the service account when configured;
 * otherwise falls back to the public CSV export (sheet must be "Anyone with the link").
 */
async function fetchRows({ url, tab }) {
  const { id, gid } = parseSheetUrl(url);
  const client = await authClient();

  if (client) {
    const range = tab ? encodeURIComponent(tab) : 'A1:ZZ5000';
    const res = await client
      .request({ url: `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}`, timeout: 15000 })
      .catch((err) => {
        const status = err.response?.status;
        if (status === 403 || status === 404) {
          throw badRequest(
            `Google denied access. Share the sheet with ${serviceAccountEmail()} (Viewer) and try again.`
          );
        }
        throw upstream(`Google Sheets error: ${err.message}`);
      });
    return fromValues(res.data.values || []);
  }

  const qs = new URLSearchParams({ format: 'csv' });
  if (gid) qs.set('gid', gid);
  if (tab) qs.set('sheet', tab);
  const csvUrl = tab
    ? `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tab)}`
    : `https://docs.google.com/spreadsheets/d/${id}/export?${qs}`;

  const res = await fetch(csvUrl, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || type.includes('text/html')) {
    throw badRequest(
      'Could not read the sheet. In Google Sheets click Share → "Anyone with the link" → Viewer, then try again.'
    );
  }
  const XLSX = require('xlsx');
  const wb = XLSX.read(await res.text(), { type: 'string' });
  const values = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: false });
  return fromValues(values);
}

module.exports = { fetchRows, parseSheetUrl, serviceAccountEmail };
