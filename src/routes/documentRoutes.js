const router = require('express').Router();
const multer = require('multer');
const path = require('path');
const { requireAuthContext, requireFamilyScope, validateClinicalAccess, authDisabled, enforceAuthz, resolveAccess, verifyDownload } = require('../middleware/context');
const { signDownload } = require('../services/signing');
const storage = require('../services/storage');
const docs = require('../models/documentModel');
const { scanBuffer } = require('../services/malwareScan');

const MAX = Number(process.env.MAX_UPLOAD_BYTES || 20 * 1024 * 1024);
const ALLOWED = new Map([
  ['application/pdf', ['.pdf']],
  ['image/jpeg', ['.jpg', '.jpeg']],
  ['image/png', ['.png']],
]);

function sanitizeFilename(name='document') {
  return String(name || 'document').replace(/[\r\n\t\0]/g, '_').replace(/["<>\\\/:|?*]+/g, '_').slice(0, 180) || 'document';
}

function detectAndValidate(buffer, name='') {
  if (!buffer || !buffer.length) { const e = new Error('Empty file'); e.status=400; e.code='validation_error'; throw e; }
  const ext = path.extname(name || '').toLowerCase();
  if (buffer.length > MAX) { const e = new Error('File too large'); e.status=413; e.code='validation_error'; throw e; }
  let mime = 'application/octet-stream';
  if (buffer.slice(0,5).toString('ascii') === '%PDF-') mime = 'application/pdf';
  else if (buffer.slice(0,3).toString('hex') === 'ffd8ff') mime = 'image/jpeg';
  else if (buffer.slice(0,8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png';
  const head = buffer.slice(0, 512).toString('utf8').toLowerCase();
  if (head.includes('<script') || head.includes('<?php') || head.startsWith('mz') || head.includes('#!')) {
    const e = new Error('Rejected potentially active or executable content'); e.status=400; e.code='validation_error'; throw e;
  }
  const allowedExts = ALLOWED.get(mime) || [];
  if (!ALLOWED.has(mime)) { const e = new Error('Unsupported file type (allowlist: PDF/JPG/PNG)'); e.status=400; e.code='validation_error'; throw e; }
  if (ext && !allowedExts.includes(ext)) { const e = new Error('Mismatched file extension/signature'); e.status=400; e.code='validation_error'; throw e; }
  return { mime, ext: ext || allowedExts[0] };
}

function parseRange(rangeHeader, size) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const parts = rangeHeader.replace(/bytes=/, '').split('-');
  let start = parts[0] ? parseInt(parts[0], 10) : NaN;
  let end = parts[1] ? parseInt(parts[1], 10) : NaN;
  if (Number.isNaN(start) && !Number.isNaN(end)) { start = Math.max(0, size - end); end = size - 1; }
  if (Number.isNaN(end)) end = size - 1;
  if (Number.isNaN(start) || start < 0 || end < start || start >= size) return { invalid: true };
  end = Math.min(end, size - 1);
  return { start, end };
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX, files: 1 } });

router.use(requireAuthContext);

async function ensureDocPermission(req, res, doc, permission) {
  if (!doc) { res.status(404).json({ error: { code: 'not_found', message: 'Document not found' } }); return null; }
  const fam = doc.family_id ? String(doc.family_id) : null;
  if (req.familyId && fam && fam !== String(req.familyId)) {
    res.status(403).json({ error: { code: 'forbidden', message: 'Access denied' } }); return null;
  }
  const familyId = fam || req.familyId || req.ctx?.familyId;
  if (req.signedAccess && permission === 'clinical:read') {
    // signed token already validated for this doc/version/family in download handler
    return { ok: true, signed: true };
  }
  const access = await resolveAccess(req, familyId, permission);
  if (!access.ok) { res.status(access.status).json({ error: { code: access.code, message: access.message } }); return null; }
  // when enforcement inactive but no family match possible in weird cases, still allow if dev
  return access;
}

router.get('/', requireFamilyScope, async (req, res, next) => {
  try {
    const access = await resolveAccess(req, req.familyId, 'clinical:read');
    if (!access.ok) return res.status(access.status).json({ error: { code: access.code, message: access.message } });
    const target_ids = req.query.target_ids ? String(req.query.target_ids).split(',').map(s=>s.trim()).filter(Boolean) : undefined;
    const rows = await docs.listDocuments({ family_id: req.familyId || null, patient_id: req.query.patient_id || null, status: req.query.status || null, unassigned: req.query.unassigned, target_type: req.query.target_type || null, target_id: req.query.target_id || null, target_ids });
    res.json({ data: rows, meta: { count: rows.length } });
  } catch (e) { next(e); }
});

async function handleUpload(req, res, next) {
  try {
    const access = await resolveAccess(req, req.familyId || req.body?.family_id, 'clinical:write');
    if (!access.ok) return res.status(access.status).json({ error: { code: access.code, message: access.message } });
    if (!req.file) return res.status(400).json({ error: { code: 'validation_error', message: 'file is required (multipart field "file")' } });
    const original = sanitizeFilename(req.file.originalname);
    const { mime, ext } = detectAndValidate(req.file.buffer, original);
    const scan = await scanBuffer(req.file.buffer, { filename: original, mime });
    req.body = req.body || {};
    req.body.patient_id = req.body.patient_id || null;
    await validateClinicalAccess(req, res, () => {});
    if (res.headersSent) return;
    const stored = await storage.storeBuffer(req.file.buffer, original);
    const actorId = req.ctx?.userId || null;
    const meta = {
      family_id: req.familyId || req.body.family_id || null,
      patient_id: req.body.patient_id || null,
      title: req.body.title || original,
      category: req.body.category || null,
      document_date: req.body.document_date || null,
      provider_id: req.body.provider_id || null,
      facility_id: req.body.facility_id || null,
      speciality_id: req.body.speciality_id || null,
      notes: req.body.notes || null,
      tags: req.body.tags ? String(req.body.tags).split(',').map(s=>s.trim()).filter(Boolean) : [],
    };
    const duplicates = meta.family_id ? await docs.findByChecksum(stored.checksum_sha256, meta.family_id) : [];
    const doc = await docs.createDocumentWithVersion(meta, {
      storage_key: stored.storage_key, checksum_sha256: stored.checksum_sha256, mime_type: mime, detected_mime_type: mime,
      file_extension: ext, size_bytes: stored.size_bytes, original_filename: original,
    }, actorId);
    res.status(201).json({ data: doc, meta: { duplicate_warning: duplicates.length > 0, duplicates, malware_scan: scan } });
  } catch (e) { next(e); }
}

router.post('/upload', requireFamilyScope, upload.single('file'), handleUpload);

router.get('/:id', requireFamilyScope, async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:read'))) return;
    const [versions, links] = await Promise.all([docs.listVersions(doc.id), docs.listLinks(doc.id)]);
    res.json({ data: { ...doc, versions, links } });
  } catch (e) { next(e); }
});

router.patch('/:id', requireFamilyScope, async (req, res, next) => {
  try {
    const existing = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, existing, 'clinical:write'))) return;
    const updated = await docs.updateMetadata(req.params.id, req.body || {});
    await docs.recordEvent(req.params.id, null, req.ctx?.userId || null, 'metadata_updated', 'success', { keys: Object.keys(req.body||{}) });
    res.json({ data: updated });
  } catch (e) { next(e); }
});

router.get('/:id/versions', requireFamilyScope, async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:read'))) return;
    res.json({ data: await docs.listVersions(doc.id) });
  } catch (e) { next(e); }
});

router.post('/:id/versions', requireFamilyScope, upload.single('file'), async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:write'))) return;
    if (!req.file) return res.status(400).json({ error: { code: 'validation_error', message: 'file is required' } });
    const original = sanitizeFilename(req.file.originalname);
    const { mime, ext } = detectAndValidate(req.file.buffer, original);
    const scan = await scanBuffer(req.file.buffer, { filename: original, mime, document_id: doc.id });
    const stored = await storage.storeBuffer(req.file.buffer, original);
    const ver = await docs.addVersion(doc.id, { storage_key: stored.storage_key, checksum_sha256: stored.checksum_sha256, mime_type: mime, detected_mime_type: mime, file_extension: ext, size_bytes: stored.size_bytes, original_filename: original }, req.ctx?.userId || null);
    res.status(201).json({ data: ver, meta: { malware_scan: scan } });
  } catch (e) { next(e); }
});

router.post('/:id/signed-download', requireFamilyScope, async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:read'))) return;
    const versionId = req.query.version_id || doc.current_version_id || null;
    const signed = signDownload(doc.id, versionId, req.familyId || doc.family_id || '', Number(req.body?.expires_in_sec || req.query?.expires_in_sec || 300));
    const qs = new URLSearchParams({ familyId: String(req.familyId || doc.family_id || ''), token: signed.token });
    if (versionId) qs.set('version_id', String(versionId));
    res.json({ data: { url: `/v1/documents/${doc.id}/download?${qs.toString()}`, expires_at: new Date(signed.exp * 1000).toISOString(), token: signed.token } });
  } catch (e) { next(e); }
});

async function downloadHandler(req, res, next) {
  try {
    const doc = await docs.getDocument(req.params.id);
    const token = req.query.token;
    if (token) {
      const versionId = req.query.version_id || doc?.current_version_id || '';
      const fam = req.familyId || req.query.familyId || req.query.family_id || doc?.family_id || '';
      const v = verifyDownload(req.params.id, versionId, fam, token);
      if (!v.ok) return res.status(403).json({ error: { code: 'forbidden', message: 'Invalid or expired download token' } });
      req.signedAccess = { exp: v.exp };
    }
    if (!(await ensureDocPermission(req, res, doc, 'clinical:read'))) return;
    const versionId = req.query.version_id;
    let ver = null;
    if (versionId) ver = await docs.getVersion(versionId);
    else { const versions = await docs.listVersions(doc.id); ver = versions[0] || null; }
    if (!ver || String(ver.document_id) !== String(doc.id)) return res.status(404).json({ error: { code: 'not_found', message: 'Document version not found' } });
    if (req.signedAccess && req.query.version_id && String(req.query.version_id) !== String(ver.id) && String(req.query.version_id) !== '') {
      return res.status(403).json({ error: { code: 'forbidden', message: 'Download token version mismatch' } });
    }

    const obj = await storage.statObject(ver.storage_key);
    if (!obj.exists) return res.status(404).json({ error: { code: 'not_found', message: 'Stored file missing' } });
    const size = Number.isFinite(obj.size) && obj.size >= 0 ? obj.size : Number(ver.size_bytes || 0);

    await docs.recordEvent(doc.id, ver.id, req.ctx?.userId || null, 'download', 'success', { version_id: ver.id, signed: !!req.signedAccess, storage_driver: storage.driver || 'local' });
    const safeName = sanitizeFilename(ver.original_filename || `document-${doc.id}`);
    const type = ver.detected_mime_type || ver.mime_type || 'application/octet-stream';
    const inline = req.query.inline === '1' || req.query.inline === 'true' || req.query.preview === '1' || req.query.disposition === 'inline';
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Security-Policy', "default-src 'none'");

    const range = parseRange(req.headers.range, size);
    if (range && range.invalid) {
      res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      return;
    }

    if (range) {
      const out = await storage.getReadStream(ver.storage_key, { start: range.start, end: range.end });
      res.status(206);
      res.setHeader('Content-Range', out.contentRange || `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader('Content-Length', String(out.contentLength != null ? out.contentLength : (range.end - range.start + 1)));
      const stream = out.stream;
      stream.on('error', (err) => { if (!res.headersSent) next(err); else try { res.destroy(err); } catch {} });
      stream.pipe(res);
    } else {
      const out = await storage.getReadStream(ver.storage_key);
      res.setHeader('Content-Length', String(out.contentLength != null ? out.contentLength : size));
      const stream = out.stream;
      stream.on('error', (err) => { if (!res.headersSent) next(err); else try { res.destroy(err); } catch {} });
      stream.pipe(res);
    }
  } catch (e) { next(e); }
}

router.get('/:id/download', requireFamilyScope, downloadHandler);

router.post('/:id/links', requireFamilyScope, async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:write'))) return;
    const { target_type, target_id, link_role, metadata } = req.body || {};
    if (!target_type || !target_id) return res.status(400).json({ error: { code: 'validation_error', message: 'target_type and target_id are required' } });
    const link = await docs.addLink(doc.id, { target_type, target_id, link_role, metadata }, req.ctx?.userId || null);
    res.status(201).json({ data: link });
  } catch (e) { next(e); }
});
router.get('/:id/links', requireFamilyScope, async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:read'))) return;
    res.json({ data: await docs.listLinks(doc.id) });
  } catch (e) { next(e); }
});
router.post('/links/:linkId/unlink', requireFamilyScope, async (req, res, next) => {
  try {
    // best-effort: need to resolve doc from link? model unlink may return link; to enforce, we require write on family scope if provided
    const access = await resolveAccess(req, req.familyId, 'clinical:write');
    if (!access.ok) return res.status(access.status).json({ error: { code: access.code, message: access.message } });
    const row = await docs.unlink(req.params.linkId, req.ctx?.userId || null);
    if (!row) return res.status(404).json({ error: { code: 'not_found', message: 'Link not found' } });
    res.json({ data: row });
  } catch (e) { next(e); }
});

router.delete('/:id', requireFamilyScope, async (req, res, next) => {
  try {
    const doc = await docs.getDocument(req.params.id);
    if (!(await ensureDocPermission(req, res, doc, 'clinical:write'))) return;
    const deleted = await docs.deleteDocument(doc.id, req.ctx?.userId || null);
    if (!deleted) return res.status(404).json({ error: { code: 'not_found', message: 'Document not found' } });
    res.json({ data: { id: doc.id, deleted: true } });
  } catch (e) { next(e); }
});

module.exports = router;
