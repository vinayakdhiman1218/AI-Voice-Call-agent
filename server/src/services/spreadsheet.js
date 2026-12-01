'use strict';
const XLSX = require('xlsx');
const { badRequest } = require('../utils/errors');

const MAX_ROWS = 5000;

/** Parse an uploaded .xlsx/.xls/.csv buffer into clean row objects. */
function parseWorkbook(buffer, { sheet } = {}) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  } catch {
    throw badRequest('Could not read that file. Please upload a valid .xlsx or .csv file.');
  }
  const names = wb.SheetNames || [];
  if (!names.length) throw badRequest('That file has no sheets.');
  const name = sheet && names.includes(sheet) ? sheet : names[0];
  const ws = wb.Sheets[name];
  const raw = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false });
  return { sheet: name, sheets: names, rows: normalise(raw) };
}

/** Convert a Google Sheets values array (first row = header) into row objects. */
function fromValues(values) {
  if (!Array.isArray(values) || values.length < 2) return [];
  const headers = values[0].map((h, i) => String(h || `Column ${i + 1}`).trim());
  const rows = values.slice(1).map((row) => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = row[i] != null ? String(row[i]) : ''; });
    return obj;
  });
  return normalise(rows);
}

function normalise(rows) {
  const out = [];
  for (const row of rows.slice(0, MAX_ROWS)) {
    const clean = {};
    let filled = 0;
    for (const [key, value] of Object.entries(row)) {
      const k = String(key).trim();
      if (!k || k.startsWith('__EMPTY')) continue;
      const v = value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').trim();
      if (!v) continue;
      clean[k] = v.slice(0, 500);
      filled += 1;
    }
    if (filled) out.push(clean);
  }
  return out;
}

module.exports = { parseWorkbook, fromValues, MAX_ROWS };
