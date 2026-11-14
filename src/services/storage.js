const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const storageRoot = path.resolve(process.env.STORAGE_ROOT || path.join(__dirname, '..', '..', 'storage'));
const docsRoot = path.join(storageRoot, 'documents');
const tmpRoot = path.join(storageRoot, 'tmp');

async function ensureDirs() {
  await fsp.mkdir(docsRoot, { recursive: true });
  await fsp.mkdir(tmpRoot, { recursive: true });
}

function safeJoin(root, key) {
  const resolved = path.resolve(root, key);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw Object.assign(new Error('Unsafe storage path'), { status: 400, code: 'validation_error' });
  }
  return resolved;
}

async function storeBuffer(buffer, originalName = '') {
  await ensureDirs();
  const ext = path.extname(originalName || '').toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const key = `${crypto.randomUUID()}${ext}`;
  const tmpPath = path.join(tmpRoot, `${key}.tmp`);
  const finalPath = safeJoin(docsRoot, key);
  try {
    await fsp.writeFile(tmpPath, buffer);
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    await fsp.rename(tmpPath, finalPath);
    return { storage_key: key, checksum_sha256: hash, size_bytes: buffer.length, absolute_path: finalPath };
  } catch (e) {
    try { await fsp.unlink(tmpPath); } catch {}
    throw e;
  }
}

function resolvePath(storageKey) {
  return safeJoin(docsRoot, storageKey);
}

async function cleanupTmp(maxAgeMs = 60 * 60 * 1000) {
  try {
    await ensureDirs();
    const entries = await fsp.readdir(tmpRoot, { withFileTypes: true });
    const now = Date.now();
    for (const e of entries) {
      if (!e.isFile()) continue;
      const p = path.join(tmpRoot, e.name);
      try {
        const st = await fsp.stat(p);
        if (now - st.mtimeMs > maxAgeMs) await fsp.unlink(p);
      } catch {}
    }
  } catch {}
}

module.exports = { ensureDirs, storeBuffer, resolvePath, cleanupTmp, docsRoot, tmpRoot, storageRoot };
