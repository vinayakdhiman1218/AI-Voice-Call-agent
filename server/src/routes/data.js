'use strict';
const express = require('express');
const multer = require('multer');
const config = require('../config');
const store = require('../store');
const { asyncHandler, str } = require('./helpers');
const { badRequest, notFound } = require('../utils/errors');
const { parseWorkbook } = require('../services/spreadsheet');
const sheets = require('../services/sheets');
const knowledge = require('../voice/knowledge');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.limits.uploadMaxBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname || '');
    cb(ok ? null : badRequest('Only .xlsx, .xls or .csv files are supported'), ok);
  },
});

function view(row) {
  let cfg = {};
  try { cfg = JSON.parse(row.config || '{}'); } catch { /* ignore */ }
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    rowCount: row.row_count,
    syncStatus: row.sync_status,
    syncError: row.sync_error,
    lastSyncedAt: row.last_synced_at,
    createdAt: row.created_at,
    sheetUrl: cfg.url || null,
    tab: cfg.tab || null,
  };
}

router.get(
  '/sources',
  asyncHandler(async (req, res) => {
    res.json({
      sources: store.sources.listByTenant(req.tenant.id).map(view),
      serviceAccount: sheets.serviceAccountEmail(),
    });
  })
);

router.post(
  '/sources/upload',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('Choose a file to upload');
    const { sheet, rows } = parseWorkbook(req.file.buffer, { sheet: str(req.body?.sheet, 80) });
    if (!rows.length) throw badRequest('That sheet has no data rows. Row 1 should hold the column headings.');
    const source = store.sources.create({
      tenantId: req.tenant.id,
      kind: 'excel',
      name: str(req.file.originalname, 120) || 'Upload',
      config: { sheet },
      rows,
    });
    knowledge.invalidate(req.tenant.id);
    res.status(201).json({ source: view(source), preview: rows.slice(0, 10) });
  })
);

router.post(
  '/sources/sheet',
  asyncHandler(async (req, res) => {
    const url = str(req.body?.url, 500);
    const tab = str(req.body?.tab, 80);
    if (!url) throw badRequest('Paste the Google Sheets link');
    const rows = await sheets.fetchRows({ url, tab });
    if (!rows.length) throw badRequest('That sheet has no data rows. Row 1 should hold the column headings.');
    const source = store.sources.create({
      tenantId: req.tenant.id,
      kind: 'google_sheet',
      name: tab || 'Google Sheet',
      config: { url, tab },
      rows,
    });
    knowledge.invalidate(req.tenant.id);
    res.status(201).json({ source: view(source), preview: rows.slice(0, 10) });
  })
);

router.post(
  '/sources/:id/sync',
  asyncHandler(async (req, res) => {
    const source = store.sources.byId(req.params.id);
    if (!source || source.tenant_id !== req.tenant.id) throw notFound('Data source not found');
    if (source.kind !== 'google_sheet') throw badRequest('Only Google Sheets can be re-synced. Re-upload the file instead.');
    let cfg = {};
    try { cfg = JSON.parse(source.config || '{}'); } catch { /* ignore */ }
    try {
      const rows = await sheets.fetchRows({ url: cfg.url, tab: cfg.tab });
      const updated = store.sources.replaceRows(source.id, req.tenant.id, rows);
      knowledge.invalidate(req.tenant.id);
      res.json({ source: view(updated) });
    } catch (err) {
      store.sources.markError(source.id, req.tenant.id, err.message);
      throw err;
    }
  })
);

router.get(
  '/sources/:id/preview',
  asyncHandler(async (req, res) => {
    const source = store.sources.byId(req.params.id);
    if (!source || source.tenant_id !== req.tenant.id) throw notFound('Data source not found');
    let rows = [];
    try { rows = JSON.parse(source.rows_json || '[]'); } catch { /* ignore */ }
    res.json({ source: view(source), preview: rows.slice(0, 25) });
  })
);

router.delete(
  '/sources/:id',
  asyncHandler(async (req, res) => {
    store.sources.remove(req.params.id, req.tenant.id);
    knowledge.invalidate(req.tenant.id);
    res.json({ ok: true });
  })
);

module.exports = router;
