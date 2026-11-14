-- FHR-047/050/053: document metadata, versions, links (M5 baseline)
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NULL,
  patient_id UUID NULL,
  title TEXT NOT NULL,
  category TEXT NULL,
  document_date DATE NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('unassigned','active','archived','deleted')),
  uploader_user_id UUID NULL,
  provider_id UUID NULL,
  facility_id UUID NULL,
  speciality_id UUID NULL,
  notes TEXT NULL,
  tags TEXT[] NOT NULL DEFAULT '{}',
  current_version_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_patient_id ON documents(patient_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_documents_family_id ON documents(family_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status) WHERE deleted_at IS NULL;
DROP TRIGGER IF EXISTS trg_documents_updated_at ON documents;
CREATE TRIGGER trg_documents_updated_at BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS document_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number INT NOT NULL,
  storage_key TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  detected_mime_type TEXT NOT NULL,
  file_extension TEXT NULL,
  size_bytes BIGINT NOT NULL,
  page_count INT NULL,
  original_filename TEXT NULL,
  uploader_user_id UUID NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  immutable BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE(document_id, version_number),
  UNIQUE(storage_key)
);
CREATE INDEX IF NOT EXISTS idx_document_versions_document_id ON document_versions(document_id);
CREATE INDEX IF NOT EXISTS idx_document_versions_checksum ON document_versions(checksum_sha256);

ALTER TABLE documents DROP CONSTRAINT IF EXISTS fk_documents_current_version;
ALTER TABLE documents ADD CONSTRAINT fk_documents_current_version FOREIGN KEY (current_version_id) REFERENCES document_versions(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS document_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('patient','case','encounter','clinical_record')),
  target_id UUID NOT NULL,
  link_role TEXT NULL,
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unlinked_at TIMESTAMPTZ NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_document_links_document_id ON document_links(document_id);
CREATE INDEX IF NOT EXISTS idx_document_links_target ON document_links(target_type, target_id) WHERE unlinked_at IS NULL;

CREATE TABLE IF NOT EXISTS document_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NULL REFERENCES documents(id) ON DELETE SET NULL,
  version_id UUID NULL REFERENCES document_versions(id) ON DELETE SET NULL,
  actor_user_id UUID NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'success',
  details JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_document_events_document_id ON document_events(document_id, created_at DESC);

COMMIT;
