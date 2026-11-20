const db = require('../config/database');
const { verifyDownload } = require('../services/signing');

let getAuth = null;
let clerkClient = null;
try { ({ getAuth, clerkClient } = require('@clerk/express')); } catch (_) { getAuth = null; clerkClient = null; }

const ROLE_PERMS = {
  owner: new Set(['*']),
  admin: new Set(['*']),
  member: new Set(['family:read','membership:read','patient:read','patient:write','clinical:read','clinical:write','master:read','export:read']),
  caregiver: new Set(['family:read','membership:read','patient:read','patient:write','clinical:read','clinical:write','master:read','export:read']),
  viewer: new Set(['family:read','membership:read','patient:read','clinical:read','master:read','export:read']),
};
function can(role, permission) {
  if (!role) return false;
  const set = ROLE_PERMS[role];
  if (!set) return false;
  return set.has('*') || set.has(permission);
}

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
function enforcementActive(req) {
  if (authDisabled()) return false;
  if (process.env.NODE_ENV === 'production') return true;
  return !!(req.ctx && req.ctx.userId);
}

async function resolveOrProvisionClerkUser(clerkUserId) {
  if (!clerkUserId) return null;
  let { rows } = await db.query(`SELECT id, email, username, status, clerk_user_id FROM users WHERE clerk_user_id = $1 AND deleted_at IS NULL LIMIT 1`, [clerkUserId]);
  if (rows[0]) return rows[0];
  let email = null, username = null;
  if (clerkClient && clerkClient.users && typeof clerkClient.users.getUser === 'function') {
    try {
      const cu = await clerkClient.users.getUser(clerkUserId);
      email = cu?.primaryEmailAddress?.emailAddress || cu?.emailAddresses?.[0]?.emailAddress || null;
      username = cu?.username || null;
    } catch (_) {}
  }
  if (email) {
    const byEmail = await db.query(`SELECT id, email, username, status, clerk_user_id FROM users WHERE lower(email)=lower($1) AND deleted_at IS NULL LIMIT 1`, [email]);
    if (byEmail.rows[0] && !byEmail.rows[0].clerk_user_id) {
      const linked = await db.query(`UPDATE users SET clerk_user_id=$2, updated_at=NOW() WHERE id=$1 RETURNING id,email,username,status,clerk_user_id`, [byEmail.rows[0].id, clerkUserId]);
      if (linked.rows[0]) return linked.rows[0];
    } else if (byEmail.rows[0] && byEmail.rows[0].clerk_user_id === clerkUserId) {
      return byEmail.rows[0];
    }
  }
  const fallbackUsername = username || (email ? email.split('@')[0] : null) || `clerk_${String(clerkUserId).replace(/^user_/, '').slice(0, 12)}`;
  try {
    const ins = await db.query(`INSERT INTO users (email, username, status, clerk_user_id) VALUES ($1,$2,'active',$3) RETURNING id,email,username,status,clerk_user_id`, [email, fallbackUsername, clerkUserId]);
    return ins.rows[0] || null;
  } catch (e) {
    if (e && e.code === '23505') {
      ({ rows } = await db.query(`SELECT id, email, username, status, clerk_user_id FROM users WHERE clerk_user_id = $1 AND deleted_at IS NULL LIMIT 1`, [clerkUserId]));
      return rows[0] || null;
    }
    throw e;
  }
}

async function getMembership(familyId, userId) {
  if (!familyId || !userId) return null;
  const { rows } = await db.query(
    `SELECT id, family_id, user_id, role, status FROM family_memberships
     WHERE family_id = $1 AND user_id = $2 AND status = 'active' AND revoked_at IS NULL AND deleted_at IS NULL LIMIT 1`,
    [familyId, userId]
  );
  return rows[0] || null;
}

async function requireAuthContext(req, res, next) {
  try {
    const disabled = authDisabled();
    const familyId = req.headers['x-family-id'] || req.query.familyId || req.query.family_id || req.body?.family_id || req.body?.familyId || null;
    let userId = null;
    let mode = disabled ? 'disabled' : 'anonymous';
    let clerkUserId = null;

    if (typeof getAuth === 'function') {
      try {
        const auth = getAuth(req);
        if (auth?.userId) {
          clerkUserId = auth.userId;
          const internal = await resolveOrProvisionClerkUser(clerkUserId);
          if (internal?.id) { userId = internal.id; mode = 'clerk'; }
        }
      } catch (_) {}
    }

    if (!userId) {
      const rawUser = req.headers['x-user-id'] || null;
      const uuid = asUuidOrNull(rawUser);
      if (uuid) { userId = uuid; mode = 'header'; }
      else if (disabled) { userId = null; mode = 'disabled'; }
      else if (rawUser && process.env.NODE_ENV !== 'production') { userId = rawUser; mode = 'dev-header'; }
    }

    req.ctx = { userId, familyId: familyId ? String(familyId) : null, mode, clerkUserId };
    if (familyId) req.familyId = String(familyId);

    if (!disabled && enforceAuthz() && !userId) {
      return res.status(401).json({ error: { code: 'unauthorized', message: 'Authenticated user context required' } });
    }
    next();
  } catch (err) { next(err); }
}

function requireFamilyScope(req, res, next) {
  const fid = req.ctx?.familyId || req.headers['x-family-id'] || req.query.familyId || req.query.family_id || req.body?.family_id || req.body?.familyId;
  if (!fid) {
    if (authDisabled() && !enforceAuthz()) return next();
    return res.status(400).json({ error: { code: 'validation_error', message: 'family scope required' } });
  }
  req.familyId = String(fid);
  if (req.ctx) req.ctx.familyId = req.familyId;
  next();
}

async function resolveAccess(req, familyId, permission) {
  const fid = familyId || req.familyId || req.ctx?.familyId || null;
  if (!fid) return { ok: false, status: 400, code: 'validation_error', message: 'family scope required' };
  req.familyId = String(fid);
  if (!enforcementActive(req)) {
    if (req.ctx?.userId) {
      const m = await getMembership(req.familyId, req.ctx.userId);
      if (m) req.membership = m;
      return { ok: true, membership: m || null, role: m?.role || null };
    }
    return { ok: true, membership: null, role: null };
  }
  if (!req.ctx?.userId) return { ok: false, status: 401, code: 'unauthorized', message: 'Authentication required' };
  const membership = await getMembership(req.familyId, req.ctx.userId);
  if (!membership) return { ok: false, status: 403, code: 'forbidden', message: 'Active family membership required' };
  req.membership = membership;
  if (permission && !can(membership.role, permission)) return { ok: false, status: 403, code: 'forbidden', message: 'Insufficient permissions' };
  return { ok: true, membership, role: membership.role };
}

async function validateClinicalAccess(req, res, next) {
  const enforced = String(process.env.ENFORCE_CLINICAL_ACCESS || '').toLowerCase() === 'true';
  req.clinicalAccess = { enforced, mode: req.ctx?.mode || 'unknown', checked: false };
  const base = process.env.CLINICAL_API_URL;
  const patientId = req.body?.patient_id || req.query?.patient_id || req.document?.patient_id || null;
  const familyId = req.familyId || req.ctx?.familyId || null;
  const userId = req.ctx?.userId || req.headers['x-user-id'] || null;
  if (!enforced) {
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
  return token;
}

module.exports = { requireAuthContext, requireFamilyScope, validateClinicalAccess, allowSignedDownload, verifyDownload, authDisabled, enforceAuthz, resolveAccess, can, enforcementActive };
