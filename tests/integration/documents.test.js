process.env.NODE_ENV = 'test';
process.env.AUTH_DISABLED = 'true';
process.env.MALWARE_SCAN_MODE = 'deny-eicar';
process.env.AI_DOCUMENT_SERVICE_TOKEN = 'test-ai-document-token';
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
process.env.DB_PORT = process.env.DB_PORT || '55432';
process.env.STORAGE_ROOT = require('path').join(__dirname, '..', '..', 'storage-test-' + Date.now());
process.env.MAX_UPLOAD_BYTES = '5120'; // small for oversized test

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const { randomUUID } = require('crypto');
const app = require('../../src/app');
const db = require('../../src/config/database');

let server; let baseUrl; let familyId; let userId;
const makePdf = () => Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF'), Buffer.from('\n')]);

async function req(method, p, { body, headers = {}, form } = {}) {
  const h = { ...headers };
  let b;
  if (form) { b = form; } else if (body !== undefined) { h['content-type'] = 'application/json'; b = JSON.stringify(body); }
  const res = await fetch(`${baseUrl}${p}`, { method, headers: h, body: b });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) return { status: res.status, json: await res.json(), headers: res.headers };
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, headers: res.headers, text: buf.toString('utf8') };
}

test.before(async () => {
  familyId = randomUUID(); userId = randomUUID();
  await db.query(`INSERT INTO families (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [familyId, 'Document service test family']);
  await db.query(`INSERT INTO users (id, username, status) VALUES ($1, $2, 'active') ON CONFLICT (id) DO NOTHING`, [userId, `doc-test-${userId}`]);
  await db.query(`INSERT INTO family_memberships (family_id, user_id, role, status) VALUES ($1, $2, 'member', 'active') ON CONFLICT DO NOTHING`, [familyId, userId]);
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise(r => server.close(r));
  await db.pool.end();
  try { fs.rmSync(process.env.STORAGE_ROOT, { recursive: true, force: true }); } catch {}
});

test('health and upload/download/version/link/unassigned flow (no-auth build mode)', async () => {
  process.env.MAX_UPLOAD_BYTES = '20971520';
  const h = await req('GET', '/health');
  assert.equal(h.status, 200);

  const form = new FormData();
  form.append('file', new Blob([makePdf()], { type: 'application/pdf' }), 'test.pdf');
  form.append('title', 'Test Doc');
  form.append('patient_id', randomUUID());
  const up = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  const docId = up.json.data.id;
  assert.ok(docId);
  assert.ok(up.json.data.current_version?.checksum_sha256);

  const list = await req('GET', `/v1/documents?familyId=${familyId}`);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.some(d => d.id === docId));

  const got = await req('GET', `/v1/documents/${docId}?familyId=${familyId}`);
  assert.equal(got.status, 200);
  assert.ok(Array.isArray(got.json.data.versions));

  const dl = await req('GET', `/v1/documents/${docId}/download?familyId=${familyId}`);
  assert.equal(dl.status, 200, dl.text || 'download failed');
  assert.ok(dl.buf && dl.buf.length > 0);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');

  const form2 = new FormData();
  form2.append('file', new Blob([Buffer.concat([makePdf(), Buffer.from('v2')])], { type: 'application/pdf' }), 'test-v2.pdf');
  const v2 = await req('POST', `/v1/documents/${docId}/versions?familyId=${familyId}`, { form: form2 });
  assert.equal(v2.status, 201, JSON.stringify(v2.json));
  assert.equal(v2.json.data.version_number, 2);

  const link = await req('POST', `/v1/documents/${docId}/links?familyId=${familyId}`, { body: { target_type: 'case', target_id: randomUUID(), link_role: 'supporting' } });
  assert.equal(link.status, 201, JSON.stringify(link.json));

  const unassign = await req('PATCH', `/v1/documents/${docId}?familyId=${familyId}`, { body: { status: 'unassigned', patient_id: null } });
  assert.equal(unassign.status, 200);

  const otherFamily = randomUUID();
  const denied = await req('GET', `/v1/documents/${docId}?familyId=${otherFamily}`);
  assert.ok([403, 404].includes(denied.status), `cross-family access should not leak document (got ${denied.status})`);
});

test('security: rejects oversized, malformed/spoofed, and malicious payloads', async () => {
  process.env.MAX_UPLOAD_BYTES = '100';
  const big = new FormData();
  big.append('file', new Blob([Buffer.alloc(200, 0x41)], { type: 'application/pdf' }), 'big.pdf');
  const tooBig = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form: big });
  assert.ok(tooBig.status === 413 || tooBig.status === 400, `expected 413/400 got ${tooBig.status}`);

  process.env.MAX_UPLOAD_BYTES = '20971520';
  const spoof = new FormData();
  spoof.append('file', new Blob([Buffer.from('not a pdf but named pdf')], { type: 'application/pdf' }), 'spoof.pdf');
  const spoofRes = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form: spoof });
  assert.equal(spoofRes.status, 400, JSON.stringify(spoofRes.json));

  const exe = new FormData();
  exe.append('file', new Blob([Buffer.from('MZ\x90\x00fake-exe')], { type: 'application/pdf' }), 'bad.pdf');
  const exeRes = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form: exe });
  assert.equal(exeRes.status, 400, JSON.stringify(exeRes.json));

  const script = new FormData();
  script.append('file', new Blob([Buffer.from('%PDF-1.4\n<script>alert(1)</script>\n%%EOF')], { type: 'application/pdf' }), 'xss.pdf');
  const scriptRes = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form: script });
  assert.equal(scriptRes.status, 400, JSON.stringify(scriptRes.json));

  const eicar = new FormData();
  eicar.append('file', new Blob([Buffer.from('%PDF-1.4\nX5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*\n%%EOF')], { type: 'application/pdf' }), 'eicar.pdf');
  const eicarRes = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form: eicar });
  assert.ok([422,400].includes(eicarRes.status), `expected malware rejection got ${eicarRes.status} ${JSON.stringify(eicarRes.json)}`);
});


test('signed download URL and HTTP range support', async () => {
  process.env.MAX_UPLOAD_BYTES = '20971520';
  const form = new FormData();
  const pdf = makePdf();
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'range.pdf');
  form.append('title', 'Range Doc');
  const up = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  const docId = up.json.data.id;

  const signed = await req('POST', `/v1/documents/${docId}/signed-download?familyId=${familyId}`, { body: { expires_in_sec: 120 } });
  assert.equal(signed.status, 200, JSON.stringify(signed.json));
  assert.ok(signed.json.data.url && signed.json.data.token);

  const dlSigned = await req('GET', signed.json.data.url);
  assert.equal(dlSigned.status, 200, dlSigned.text || 'signed download failed');
  assert.ok((dlSigned.headers.get('accept-ranges') || '').includes('bytes'));

  const dlRange = await req('GET', `/v1/documents/${docId}/download?familyId=${familyId}`, { headers: { range: 'bytes=0-4' } });
  assert.equal(dlRange.status, 206, `expected 206 got ${dlRange.status}`);
  assert.ok((dlRange.headers.get('content-range') || '').startsWith('bytes 0-4/'));
});

test('enforced authz mode denies unauthorised/missing-context access and allows valid context', async () => {
  process.env.MAX_UPLOAD_BYTES = '20971520';
  const prevAuth = process.env.AUTH_DISABLED;
  const prevEnf = process.env.ENFORCE_AUTHZ;
  process.env.AUTH_DISABLED = 'false';
  process.env.ENFORCE_AUTHZ = 'true';
  try {
    // create doc as authenticated user in family
    const form = new FormData();
    form.append('file', new Blob([makePdf()], { type: 'application/pdf' }), 'auth.pdf');
    const up = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form, headers: { 'x-user-id': userId, 'x-family-id': familyId } });
    assert.equal(up.status, 201, JSON.stringify(up.json));
    const docId = up.json.data.id;

    // missing auth context denied
    const noCtx = await req('GET', `/v1/documents/${docId}?familyId=${familyId}`);
    assert.ok([401,403].includes(noCtx.status), `expected 401/403 got ${noCtx.status}`);

    // missing family scope denied
    const noScope = await req('GET', `/v1/documents/${docId}`, { headers: { 'x-user-id': userId } });
    assert.ok([400,401,403].includes(noScope.status), `expected scope/auth denial got ${noScope.status}`);

    // wrong family denied
    const otherFam = randomUUID();
    const wrongFam = await req('GET', `/v1/documents/${docId}?familyId=${otherFam}`, { headers: { 'x-user-id': userId, 'x-family-id': otherFam } });
    assert.ok([403,404].includes(wrongFam.status), `expected cross-family denial got ${wrongFam.status}`);

    // valid context allowed
    const ok = await req('GET', `/v1/documents/${docId}?familyId=${familyId}`, { headers: { 'x-user-id': userId, 'x-family-id': familyId } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));

    // signed download remains an authorised mechanism when token valid
    const signed = await req('POST', `/v1/documents/${docId}/signed-download?familyId=${familyId}`, { body: {}, headers: { 'x-user-id': userId, 'x-family-id': familyId } });
    assert.equal(signed.status, 200, JSON.stringify(signed.json));
    const dl = await req('GET', signed.json.data.url, { headers: { 'x-user-id': userId, 'x-family-id': familyId } });
    assert.equal(dl.status, 200, 'signed download should work in enforced mode');
  } finally {
    process.env.AUTH_DISABLED = prevAuth;
    process.env.ENFORCE_AUTHZ = prevEnf;
  }
});

test('internal AI endpoints require service token and exact family scope', async () => {
  process.env.MAX_UPLOAD_BYTES = '20971520';
  const pdf = makePdf();
  const patientId = randomUUID();
  const caseId = randomUUID();
  const form = new FormData();
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'ai.pdf');
  form.append('patient_id', patientId);
  const up = await req('POST', `/v1/documents/upload?familyId=${familyId}`, { form });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  const versionId = up.json.data.current_version.id;
  const docId = up.json.data.id;

  const link = await req('POST', `/v1/documents/${docId}/links?familyId=${familyId}`, {
    body: { target_type: 'case', target_id: caseId, link_role: 'primary' },
  });
  assert.equal(link.status, 201, JSON.stringify(link.json));

  const headers = {
    authorization: 'Bearer test-ai-document-token',
    'x-family-id': familyId,
    'x-user-id': userId,
    'x-job-id': randomUUID(),
    'x-request-id': 'req-ai-internal-test',
  };
  const content = await req('GET', `/internal/v1/documents/${versionId}/content`, { headers });
  assert.equal(content.status, 200, content.text || 'internal content failed');
  assert.equal(content.buf.toString('base64'), pdf.toString('base64'));

  const meta = await req('GET', `/internal/v1/documents/${versionId}/metadata`, { headers });
  assert.equal(meta.status, 200, JSON.stringify(meta.json));
  assert.equal(meta.json.data.document_id, docId);
  assert.equal(meta.json.data.patient_id, patientId);
  assert.equal(meta.json.data.case_id, caseId);

  const noToken = await req('GET', `/internal/v1/documents/${versionId}/content`, {
    headers: { 'x-family-id': familyId, 'x-user-id': userId },
  });
  assert.equal(noToken.status, 401);

  const wrongFamily = await req('GET', `/internal/v1/documents/${versionId}/content`, {
    headers: { ...headers, 'x-family-id': randomUUID() },
  });
  assert.equal(wrongFamily.status, 404);

  const noUser = await req('GET', `/internal/v1/documents/${versionId}/content`, {
    headers: { authorization: headers.authorization, 'x-family-id': familyId },
  });
  assert.equal(noUser.status, 400);
});
