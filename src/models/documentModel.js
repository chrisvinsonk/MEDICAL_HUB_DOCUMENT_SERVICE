const db = require('../config/database');

async function createDocumentWithVersion(meta, version, actorId=null) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const docRes = await client.query(
      `INSERT INTO documents (family_id,patient_id,title,category,document_date,status,uploader_user_id,provider_id,facility_id,speciality_id,notes,tags)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [meta.family_id || null, meta.patient_id || null, meta.title || version.original_filename || 'Untitled document', meta.category || null, meta.document_date || null, meta.patient_id ? 'active' : 'unassigned', actorId, meta.provider_id || null, meta.facility_id || null, meta.speciality_id || null, meta.notes || null, meta.tags || []]
    );
    const doc = docRes.rows[0];
    const verRes = await client.query(
      `INSERT INTO document_versions (document_id,version_number,storage_key,checksum_sha256,mime_type,detected_mime_type,file_extension,size_bytes,page_count,original_filename,uploader_user_id)
       VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [doc.id, version.storage_key, version.checksum_sha256, version.mime_type, version.detected_mime_type, version.file_extension || null, version.size_bytes, version.page_count || null, version.original_filename || null, actorId]
    );
    const ver = verRes.rows[0];
    await client.query(`UPDATE documents SET current_version_id=$2, updated_at=NOW() WHERE id=$1`, [doc.id, ver.id]);
    await client.query(`INSERT INTO document_events (document_id,version_id,actor_user_id,action,outcome,details) VALUES ($1,$2,$3,'upload','success',$4)`, [doc.id, ver.id, actorId, JSON.stringify({ checksum: version.checksum_sha256, size: version.size_bytes })]);
    await client.query('COMMIT');
    return { ...doc, current_version_id: ver.id, current_version: ver };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function addVersion(documentId, version, actorId=null) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const d = await client.query(`SELECT * FROM documents WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [documentId]);
    if (!d.rows[0]) { const err = new Error('Document not found'); err.status=404; err.code='not_found'; throw err; }
    const n = await client.query(`SELECT COALESCE(MAX(version_number),0)+1 AS next FROM document_versions WHERE document_id=$1`, [documentId]);
    const next = Number(n.rows[0].next);
    const verRes = await client.query(
      `INSERT INTO document_versions (document_id,version_number,storage_key,checksum_sha256,mime_type,detected_mime_type,file_extension,size_bytes,page_count,original_filename,uploader_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [documentId, next, version.storage_key, version.checksum_sha256, version.mime_type, version.detected_mime_type, version.file_extension || null, version.size_bytes, version.page_count || null, version.original_filename || null, actorId]
    );
    const ver = verRes.rows[0];
    await client.query(`UPDATE documents SET current_version_id=$2, updated_at=NOW() WHERE id=$1`, [documentId, ver.id]);
    await client.query(`INSERT INTO document_events (document_id,version_id,actor_user_id,action,outcome,details) VALUES ($1,$2,$3,'version_added','success',$4)`, [documentId, ver.id, actorId, JSON.stringify({ version_number: next, checksum: version.checksum_sha256 })]);
    await client.query('COMMIT');
    return ver;
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function listDocuments({ family_id, patient_id, status, unassigned, target_type, target_id, target_ids } = {}) {
  const params=[]; const where=['d.deleted_at IS NULL'];
  let join = '';
  if (family_id) { params.push(family_id); where.push(`d.family_id=$${params.length}`); }
  if (patient_id) { params.push(patient_id); where.push(`d.patient_id=$${params.length}`); }
  if (status) { params.push(status); where.push(`d.status=$${params.length}`); }
  if (unassigned === 'true' || unassigned === true) where.push(`(d.patient_id IS NULL OR d.status='unassigned')`);
  if (target_type) {
    params.push(target_type); where.push(`l.target_type=$${params.length}`);
    const ids = Array.isArray(target_ids) ? target_ids.filter(Boolean) : (target_id ? [target_id] : (target_ids ? String(target_ids).split(',').map(s=>s.trim()).filter(Boolean) : []));
    if (ids.length) { params.push(ids); where.push(`l.target_id = ANY($${params.length}::uuid[])`); }
    join = 'JOIN document_links l ON l.document_id=d.id AND l.unlinked_at IS NULL';
  }
  const selectExtra = target_type ? ', l.target_type AS link_target_type, l.target_id AS link_target_id, l.link_role, l.id AS link_id' : '';
  const sql = `SELECT DISTINCT ON (d.id${target_type ? ', l.target_id' : ''}) d.*, v.version_number AS current_version_number, v.checksum_sha256, v.mime_type, v.detected_mime_type, v.size_bytes, v.original_filename${selectExtra}
    FROM documents d ${join} LEFT JOIN document_versions v ON v.id=d.current_version_id
    WHERE ${where.join(' AND ')} ORDER BY d.id${target_type ? ', l.target_id' : ''}, d.updated_at DESC, d.created_at DESC`;
  const { rows } = await db.query(sql, params);
  if (target_type) {
    return rows.sort((a,b)=> String(b.updated_at||b.created_at||'').localeCompare(String(a.updated_at||a.created_at||'')));
  }
  return rows;
}

async function getDocument(id) {
  const { rows } = await db.query(`SELECT d.*, v.storage_key, v.checksum_sha256, v.mime_type, v.detected_mime_type, v.size_bytes, v.version_number AS current_version_number, v.original_filename
    FROM documents d LEFT JOIN document_versions v ON v.id=d.current_version_id WHERE d.id=$1 AND d.deleted_at IS NULL`, [id]);
  return rows[0] || null;
}

async function listVersions(documentId) {
  const { rows } = await db.query(`SELECT * FROM document_versions WHERE document_id=$1 ORDER BY version_number DESC`, [documentId]);
  return rows;
}
async function getVersion(versionId) {
  const { rows } = await db.query(`SELECT dv.*, d.family_id, d.patient_id, d.document_date, d.speciality_id, d.status AS document_status FROM document_versions dv JOIN documents d ON d.id=dv.document_id WHERE dv.id=$1 AND d.deleted_at IS NULL`, [versionId]);
  return rows[0] || null;
}

async function updateMetadata(id, patch) {
  const { rows } = await db.query(
    `UPDATE documents SET title=COALESCE($2,title), category=COALESCE($3,category), document_date=COALESCE($4,document_date), status=COALESCE($5,status), patient_id=COALESCE($6,patient_id), family_id=COALESCE($7,family_id), notes=COALESCE($8,notes), tags=COALESCE($9,tags), provider_id=COALESCE($10,provider_id), facility_id=COALESCE($11,facility_id), speciality_id=COALESCE($12,speciality_id), updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING *`,
    [id, patch.title ?? null, patch.category ?? null, patch.document_date ?? null, patch.status ?? null, patch.patient_id ?? null, patch.family_id ?? null, patch.notes ?? null, patch.tags ?? null, patch.provider_id ?? null, patch.facility_id ?? null, patch.speciality_id ?? null]
  );
  return rows[0] || null;
}

async function addLink(documentId, { target_type, target_id, link_role, metadata }, actorId=null) {
  const { rows } = await db.query(`INSERT INTO document_links (document_id,target_type,target_id,link_role,created_by,metadata) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [documentId, target_type, target_id, link_role || null, actorId, metadata || {}]);
  await db.query(`INSERT INTO document_events (document_id,actor_user_id,action,outcome,details) VALUES ($1,$2,'link_added','success',$3)`, [documentId, actorId, JSON.stringify({ target_type, target_id, link_role })]);
  return rows[0];
}
async function listLinks(documentId) { const { rows } = await db.query(`SELECT * FROM document_links WHERE document_id=$1 AND unlinked_at IS NULL ORDER BY created_at DESC`, [documentId]); return rows; }
async function unlink(linkId, actorId=null) {
  const { rows } = await db.query(`UPDATE document_links SET unlinked_at=NOW() WHERE id=$1 AND unlinked_at IS NULL RETURNING *`, [linkId]);
  if (rows[0]) await db.query(`INSERT INTO document_events (document_id,actor_user_id,action,outcome,details) VALUES ($1,$2,'link_removed','success',$3)`, [rows[0].document_id, actorId, JSON.stringify({ link_id: linkId })]);
  return rows[0] || null;
}
async function findByChecksum(checksum, family_id=null) {
  const params=[checksum]; let where='dv.checksum_sha256=$1';
  if (family_id) { params.push(family_id); where += ` AND d.family_id=$${params.length}`; }
  const { rows } = await db.query(`SELECT dv.*, d.id AS document_id, d.title, d.patient_id, d.family_id FROM document_versions dv JOIN documents d ON d.id=dv.document_id WHERE ${where} AND d.deleted_at IS NULL LIMIT 10`, params);
  return rows;
}
async function recordEvent(documentId, versionId, actorId, action, outcome='success', details=null) {
  await db.query(`INSERT INTO document_events (document_id,version_id,actor_user_id,action,outcome,details) VALUES ($1,$2,$3,$4,$5,$6)`, [documentId||null, versionId||null, actorId||null, action, outcome, details?JSON.stringify(details):null]);
}

async function deleteDocument(id, actorId=null) {
  const { rows } = await db.query(`UPDATE documents SET deleted_at=NOW(), updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING *`, [id]);
  const row = rows[0] || null;
  if (row) await recordEvent(id, row.current_version_id || null, actorId, 'deleted', 'success', null);
  return row;
}

module.exports = { createDocumentWithVersion, addVersion, listDocuments, getDocument, listVersions, getVersion, updateMetadata, addLink, listLinks, unlink, findByChecksum, recordEvent, deleteDocument };
