const crypto = require('crypto');

function secret() { return process.env.DOWNLOAD_SIGNING_SECRET || process.env.JWT_SECRET || 'dev-insecure-signing-secret'; }

function signDownload(docId, versionId, familyId, expiresInSec = 300) {
  const exp = Math.floor(Date.now() / 1000) + Number(expiresInSec || 300);
  const payload = `${docId}:${versionId || ''}:${familyId || ''}:${exp}`;
  const sig = crypto.createHmac('sha256', secret()).update(payload).digest('hex');
  return { token: `${exp}.${sig}`, exp };
}

function verifyDownload(docId, versionId, familyId, token) {
  if (!token) return { ok: false, reason: 'missing_token' };
  const [expStr, sig] = String(token).split('.');
  const exp = Number(expStr);
  if (!exp || !sig || exp < Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired_or_invalid' };
  const payload = `${docId}:${versionId || ''}:${familyId || ''}:${exp}`;
  const expected = crypto.createHmac('sha256', secret()).update(payload).digest('hex');
  try {
    const ok = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    return { ok, reason: ok ? 'ok' : 'bad_signature', exp };
  } catch { return { ok: false, reason: 'bad_signature' }; }
}

module.exports = { signDownload, verifyDownload };
