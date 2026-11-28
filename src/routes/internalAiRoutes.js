// Internal, service-token-only document access for the AI service.
// Scope is supplied by the AI job (never by the browser) and always checked against
// the document's owning family. Real-auth deployments additionally require an active
// membership for the delegated user; dev-header mode keeps the documented seam.

const router = require('express').Router();
const crypto = require('crypto');
const db = require('../config/database');
const docs = require('../models/documentModel');
const storage = require('../services/storage');
const { authDisabled, can } = require('../middleware/context');

const MAX_CONTENT_BYTES = Number(process.env.AI_INTERNAL_MAX_BYTES || 25 * 1024 * 1024);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function configuredToken() {
  return process.env.AI_DOCUMENT_SERVICE_TOKEN || process.env.DOCUMENT_SERVICE_TOKEN || '';
}

function requireServiceToken(req, res, next) {
  const expected = configuredToken();
  const header = String(req.headers.authorization || '');
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: { code: 'unauthorized', message: 'Service token required' } });
  }
  next();
}

function requireAiScope(req, res, next) {
  const familyId = req.headers['x-family-id'];
  const userId = req.headers['x-user-id'];
  if (!familyId || !userId) {
    return res.status(400).json({ error: { code: 'validation_error', message: 'family/user scope required' } });
  }
  req.aiScope = {
    familyId: String(familyId),
    userId: String(userId),
    jobId: req.headers['x-job-id'] ? String(req.headers['x-job-id']) : null,
    requestId: req.headers['x-request-id'] ? String(req.headers['x-request-id']) : null,
  };
  next();
}

async function delegatedMembership(scope) {
  if (authDisabled()) return true;
  const { rows } = await db.query(
    `SELECT role FROM family_memberships
     WHERE family_id=$1 AND user_id=$2 AND status='active'
       AND revoked_at IS NULL AND deleted_at IS NULL LIMIT 1`,
    [scope.familyId, scope.userId]
  );
  return !!rows[0] && can(rows[0].role, 'clinical:read');
}

async function scopedVersion(req, res) {
  const versionId = String(req.params.versionId || '');
  if (!UUID_RE.test(versionId)) {
    res.status(400).json({ error: { code: 'validation_error', message: 'Invalid document version id' } });
    return null;
  }
  const version = await docs.getVersion(versionId);
  if (!version || String(version.family_id) !== req.aiScope.familyId) {
    res.status(404).json({ error: { code: 'not_found', message: 'Document version not found in scope' } });
    return null;
  }
  if (!(await delegatedMembership(req.aiScope))) {
    res.status(403).json({ error: { code: 'forbidden', message: 'Delegated user cannot read this family' } });
    return null;
  }
  return version;
}

router.use(requireServiceToken, requireAiScope);

router.get('/:versionId/content', async (req, res, next) => {
  try {
    const version = await scopedVersion(req, res);
    if (!version) return;
    const stat = await storage.statObject(version.storage_key);
    if (!stat.exists) return res.status(404).json({ error: { code: 'not_found', message: 'Stored file missing' } });
    if (stat.size > MAX_CONTENT_BYTES) {
      return res.status(413).json({ error: { code: 'validation_error', message: 'Document exceeds AI content limit' } });
    }
    const content = await storage.readObject(version.storage_key);
    await docs.recordEvent(version.document_id, version.id, null, 'ai_internal_content', 'success', {
      job_id: req.aiScope.jobId,
      request_id: req.aiScope.requestId,
      user_id: req.aiScope.userId,
      size_bytes: content.length,
    });
    res.setHeader('Content-Type', version.detected_mime_type || version.mime_type || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(content);
  } catch (e) { next(e); }
});

router.get('/:versionId/metadata', async (req, res, next) => {
  try {
    const version = await scopedVersion(req, res);
    if (!version) return;
    const { rows: links } = await db.query(
      `SELECT target_type, target_id FROM document_links
       WHERE document_id=$1 AND unlinked_at IS NULL AND target_type IN ('case','encounter')
       ORDER BY created_at DESC`,
      [version.document_id]
    );
    const firstLink = (type) => links.find((link) => link.target_type === type)?.target_id || null;
    let speciality = null;
    if (version.speciality_id) {
      try {
        const { rows } = await db.query(
          `SELECT name FROM specialities WHERE id=$1 AND is_active=TRUE LIMIT 1`,
          [version.speciality_id]
        );
        speciality = rows[0]?.name || null;
      } catch {
        speciality = null;
      }
    }
    await docs.recordEvent(version.document_id, version.id, null, 'ai_internal_metadata', 'success', {
      job_id: req.aiScope.jobId,
      request_id: req.aiScope.requestId,
      user_id: req.aiScope.userId,
    });
    return res.json({
      data: {
        document_id: version.document_id,
        patient_id: version.patient_id,
        case_id: firstLink('case'),
        encounter_id: firstLink('encounter'),
        document_date: version.document_date,
        speciality,
      },
    });
  } catch (e) { next(e); }
});

module.exports = router;
