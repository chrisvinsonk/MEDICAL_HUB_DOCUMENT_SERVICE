const { verifyDownload } = require('../services/signing');

function authDisabled() {
  return String(process.env.AUTH_DISABLED || '').toLowerCase() === 'true' || process.env.AUTH_DISABLED === '1';
}
function enforceAuthz() {
  return String(process.env.ENFORCE_AUTHZ || '').toLowerCase() === 'true' || process.env.ENFORCE_AUTHZ === '1';
}
function asUuidOrNull(v) {
  if (!v) return null;
  const s = String(v);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s) ? s : null;
}

function requireAuthContext(req, res, next) {
  const disabled = authDisabled();
  const rawUser = req.headers['x-user-id'] || null;
  const userId = asUuidOrNull(rawUser) || (disabled ? null : rawUser);
  const familyId = req.headers['x-family-id'] || req.query.familyId || req.query.family_id || req.body?.family_id || req.body?.familyId || null;
  req.ctx = { userId, familyId, mode: disabled ? 'disabled' : 'header', rawUser: rawUser || null };
  if (familyId) req.familyId = String(familyId);
  if (!disabled && enforceAuthz() && !userId) {
    return res.status(401).json({ error: { code: 'unauthorized', message: 'Authenticated user context required' } });
  }
  next();
}

function requireFamilyScope(req, res, next) {
  const disabled = authDisabled();
  const fid = req.ctx?.familyId || req.headers['x-family-id'] || req.query.familyId || req.query.family_id || req.body?.family_id || req.body?.familyId;
  if (!fid) {
    if (disabled && !enforceAuthz()) return next();
    return res.status(400).json({ error: { code: 'validation_error', message: 'family scope required' } });
  }
  req.familyId = String(fid);
  next();
}

async function validateClinicalAccess(req, res, next) {
  // Service-to-service Clinical API authz/ownership enforcement hook.
  const disabled = authDisabled();
  const enforced = String(process.env.ENFORCE_CLINICAL_ACCESS || '').toLowerCase() === 'true';
  req.clinicalAccess = { enforced, mode: req.ctx?.mode || 'unknown', checked: false };
  const base = process.env.CLINICAL_API_URL;
  const patientId = req.body?.patient_id || req.query?.patient_id || req.document?.patient_id || null;
  const familyId = req.familyId || req.ctx?.familyId || null;
  const userId = req.ctx?.userId || req.headers['x-user-id'] || null;
  if (!enforced) {
    // best-effort check when configured, but don't block baseline/no-auth flows
    if (base && patientId && familyId) {
      try {
        const url = `${String(base).replace(/\/$/, '')}/v1/patients/${encodeURIComponent(patientId)}?familyId=${encodeURIComponent(familyId)}`;
        const headers = { 'x-family-id': String(familyId) };
        if (userId) headers['x-user-id'] = String(userId);
        if (process.env.CLINICAL_API_SERVICE_TOKEN) headers['authorization'] = `Bearer ${process.env.CLINICAL_API_SERVICE_TOKEN}`;
        const resp = await fetch(url, { headers });
        if (resp.ok) req.clinicalAccess.checked = true;
      } catch {}
    }
    return next();
  }
  // strict enforcement requested: require upstream validation when patient context present
  if (!base) return res.status(503).json({ error: { code: 'authz_unavailable', message: 'Clinical API access validation not configured' } });
  if (!patientId || !familyId) { req.clinicalAccess.checked = false; return next(); }
  try {
    const url = `${String(base).replace(/\/$/, '')}/v1/patients/${encodeURIComponent(patientId)}?familyId=${encodeURIComponent(familyId)}`;
    const headers = { 'x-family-id': String(familyId) };
    if (userId) headers['x-user-id'] = String(userId);
    if (process.env.CLINICAL_API_SERVICE_TOKEN) headers['authorization'] = `Bearer ${process.env.CLINICAL_API_SERVICE_TOKEN}`;
    const resp = await fetch(url, { headers });
    if (resp.status === 404) return res.status(404).json({ error: { code: 'not_found', message: 'Patient not found or inaccessible' } });
    if (resp.status === 401 || resp.status === 403) return res.status(403).json({ error: { code: 'forbidden', message: 'Clinical access denied' } });
    if (!resp.ok) return res.status(503).json({ error: { code: 'authz_unavailable', message: 'Clinical access validation failed' } });
    req.clinicalAccess.checked = true;
    return next();
  } catch (e) {
    return res.status(503).json({ error: { code: 'authz_unavailable', message: 'Clinical access validation error' } });
  }
}

function allowSignedDownload(req) {
  const token = req.query.token;
  if (!token) return null;
  // doc/version/family validated later in route; token checked there with actual ids
  return token;
}

module.exports = { requireAuthContext, requireFamilyScope, validateClinicalAccess, allowSignedDownload, verifyDownload, authDisabled, enforceAuthz };
