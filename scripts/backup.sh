#!/usr/bin/env bash
set -euo pipefail
# Backup document metadata (DB) and file storage. Requires pg_dump and DB env vars.
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TS="$(date +%Y%m%d_%H%M%S)"
OUT_DIR="${1:-$ROOT_DIR/backups/$TS}"
mkdir -p "$OUT_DIR"
DB_HOST="${DB_HOST:-localhost}"; DB_PORT="${DB_PORT:-55432}"; DB_NAME="${DB_NAME:-medical_hub}"; DB_USER="${DB_USER:-medical_hub}"
export PGPASSWORD="${DB_PASSWORD:-medical_hub}"
echo "Backing up document tables to $OUT_DIR/documents.sql"
pg_dump -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" \
  -t documents -t document_versions -t document_links -t document_events -t schema_migrations > "$OUT_DIR/documents.sql"
STORAGE_ROOT="${STORAGE_ROOT:-$ROOT_DIR/storage}"
if [ -d "$STORAGE_ROOT/documents" ]; then
  echo "Archiving storage from $STORAGE_ROOT/documents"
  tar -czf "$OUT_DIR/document-files.tar.gz" -C "$STORAGE_ROOT" documents
fi
echo "Backup complete: $OUT_DIR"
