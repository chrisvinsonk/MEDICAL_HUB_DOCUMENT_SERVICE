const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

const driver = String(process.env.STORAGE_DRIVER || 'local').toLowerCase();

const storageRoot = path.resolve(process.env.STORAGE_ROOT || path.join(__dirname, '..', '..', 'storage'));
const docsRoot = path.join(storageRoot, 'documents');
const tmpRoot = path.join(storageRoot, 'tmp');

function safeJoin(root, key) {
  const resolved = path.resolve(root, key);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw Object.assign(new Error('Unsafe storage path'), { status: 400, code: 'validation_error' });
  }
  return resolved;
}

function isS3Driver() {
  return driver === 's3' || driver === 'garage' || driver === 'object' || driver === 'object-storage';
}

let s3Client = null;
let s3Bucket = null;
let s3Prefix = '';

function getS3() {
  if (!isS3Driver()) return null;
  if (s3Client) return { client: s3Client, bucket: s3Bucket, prefix: s3Prefix };
  const { S3Client } = require('@aws-sdk/client-s3');

  // Garage / self-hosted S3-compatible backend (NOT AWS S3).
  // Configure a custom endpoint (e.g. http://localhost:3900) and region (e.g. "garage").
  const endpoint = process.env.S3_ENDPOINT || process.env.GARAGE_S3_ENDPOINT;
  const region = process.env.S3_REGION || process.env.GARAGE_S3_REGION || 'garage';
  const bucket = process.env.S3_BUCKET || process.env.GARAGE_S3_BUCKET;
  // Keys generated locally via Garage CLI (e.g. `garage key create`), not AWS IAM.
  const accessKeyId = process.env.S3_ACCESS_KEY_ID || process.env.GARAGE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || process.env.GARAGE_SECRET_ACCESS_KEY;
  // Garage typically requires path-style addressing.
  const forcePathStyle = String(process.env.S3_FORCE_PATH_STYLE ?? 'true').toLowerCase() !== 'false';

  if (!endpoint) throw Object.assign(new Error('S3_ENDPOINT is required for Garage/self-hosted S3 storage (custom endpoint, e.g. http://localhost:3900). AWS endpoints are not used.'), { status: 500, code: 'config_error' });
  if (!bucket) throw Object.assign(new Error('S3_BUCKET is required when STORAGE_DRIVER is s3/garage'), { status: 500, code: 'config_error' });
  if (!accessKeyId || !secretAccessKey) throw Object.assign(new Error('S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required (Garage CLI keys) when STORAGE_DRIVER is s3/garage'), { status: 500, code: 'config_error' });

  const cfg = {
    endpoint,
    region,
    forcePathStyle,
    credentials: { accessKeyId, secretAccessKey },
  };
  s3Client = new S3Client(cfg);
  s3Bucket = bucket;
  s3Prefix = String(process.env.S3_OBJECT_PREFIX || process.env.S3_PREFIX || '').replace(/^\/+/, '');
  if (s3Prefix && !s3Prefix.endsWith('/')) s3Prefix += '/';
  return { client: s3Client, bucket: s3Bucket, prefix: s3Prefix };
}

function objectKey(storageKey) {
  if (!isS3Driver()) return storageKey;
  const { prefix } = getS3();
  return `${prefix}${storageKey}`;
}

async function ensureDirs() {
  if (isS3Driver()) {
    getS3(); // validate config early
    await fsp.mkdir(tmpRoot, { recursive: true }).catch(() => {});
    return;
  }
  await fsp.mkdir(docsRoot, { recursive: true });
  await fsp.mkdir(tmpRoot, { recursive: true });
}

async function storeBuffer(buffer, originalName = '') {
  await ensureDirs();
  const ext = path.extname(originalName || '').toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const key = `${crypto.randomUUID()}${ext}`;
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');

  if (isS3Driver()) {
    const { client, bucket } = getS3();
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: objectKey(key),
      Body: buffer,
      ContentLength: buffer.length,
      // ContentType intentionally omitted; mime is tracked in DB/version metadata
    }));
    return { storage_key: key, checksum_sha256: hash, size_bytes: buffer.length };
  }

  const tmpPath = path.join(tmpRoot, `${key}.tmp`);
  const finalPath = safeJoin(docsRoot, key);
  try {
    await fsp.writeFile(tmpPath, buffer);
    await fsp.rename(tmpPath, finalPath);
    return { storage_key: key, checksum_sha256: hash, size_bytes: buffer.length, absolute_path: finalPath };
  } catch (e) {
    try { await fsp.unlink(tmpPath); } catch {}
    throw e;
  }
}

async function statObject(storageKey) {
  if (isS3Driver()) {
    const { client, bucket } = getS3();
    const { HeadObjectCommand } = require('@aws-sdk/client-s3');
    try {
      const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey(storageKey) }));
      return { size: Number(out.ContentLength || 0), exists: true };
    } catch (e) {
      if (e && (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404 || e.Code === 'NotFound' || e.code === 'NotFound')) {
        return { size: 0, exists: false };
      }
      throw e;
    }
  }
  const filePath = safeJoin(docsRoot, storageKey);
  try {
    const st = await fsp.stat(filePath);
    return { size: st.size, exists: true };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { size: 0, exists: false };
    throw e;
  }
}

async function getReadStream(storageKey, opts = {}) {
  if (isS3Driver()) {
    const { client, bucket } = getS3();
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const params = { Bucket: bucket, Key: objectKey(storageKey) };
    if (opts && Number.isInteger(opts.start) && Number.isInteger(opts.end)) {
      params.Range = `bytes=${opts.start}-${opts.end}`;
    }
    const out = await client.send(new GetObjectCommand(params));
    const body = out.Body;
    // Body can be a Node Readable stream or a web stream in newer runtimes
    let stream = body;
    if (body && typeof body.pipe !== 'function' && typeof body.getReader === 'function' && Readable.fromWeb) {
      stream = Readable.fromWeb(body);
    }
    return { stream, contentLength: out.ContentLength != null ? Number(out.ContentLength) : null, contentRange: out.ContentRange || null, statusCode: out.$metadata?.httpStatusCode || 200 };
  }
  const filePath = safeJoin(docsRoot, storageKey);
  if (opts && Number.isInteger(opts.start) && Number.isInteger(opts.end)) {
    return { stream: fs.createReadStream(filePath, { start: opts.start, end: opts.end }), contentLength: opts.end - opts.start + 1, contentRange: null, statusCode: 206 };
  }
  const st = await fsp.stat(filePath);
  return { stream: fs.createReadStream(filePath), contentLength: st.size, contentRange: null, statusCode: 200 };
}

async function readObject(storageKey) {
  if (isS3Driver()) {
    const { client, bucket } = getS3();
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey(storageKey) }));
    const body = out.Body;
    if (body && typeof body.transformToByteArray === 'function') return Buffer.from(await body.transformToByteArray());
    if (body && typeof body.arrayBuffer === 'function') return Buffer.from(await body.arrayBuffer());
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  return fsp.readFile(safeJoin(docsRoot, storageKey));
}

async function removeObject(storageKey) {
  if (!storageKey) return;
  if (isS3Driver()) {
    const { client, bucket } = getS3();
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    try { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey(storageKey) })); } catch {}
    return;
  }
  try { await fsp.unlink(safeJoin(docsRoot, storageKey)); } catch {}
}

function resolvePath(storageKey) {
  // Only meaningful for local driver; kept for backward compatibility.
  if (isS3Driver()) return null;
  return safeJoin(docsRoot, storageKey);
}

async function cleanupTmp(maxAgeMs = 60 * 60 * 1000) {
  try {
    await fsp.mkdir(tmpRoot, { recursive: true });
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

module.exports = {
  ensureDirs,
  storeBuffer,
  statObject,
  getReadStream,
  readObject,
  removeObject,
  resolvePath,
  cleanupTmp,
  docsRoot,
  tmpRoot,
  storageRoot,
  driver,
  isS3Driver,
};
