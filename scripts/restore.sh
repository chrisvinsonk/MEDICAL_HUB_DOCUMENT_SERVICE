#!/usr/bin/env bash
set -euo pipefail
# Restore document metadata and file storage from a backup directory.
if [ $# -lt 1 ]; then echo "Usage: $0 <backup_dir>"; exit 1; fi
BK="$1"; ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DB_HOST="${DB_HOST:-localhost}"; DB_PORT="${DB_PORT:-55432}"; DB_NAME="${DB_NAME:-medical_hub}"; DB_USER="${DB_USER:-medical_hub}"
export PGPASSWORD="${DB_PASSWORD:-medical_hub}"
if [ -f "$BK/documents.sql" ]; then
  echo "Restoring DB objects from $BK/documents.sql (review before use in production)"
  psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -f "$BK/documents.sql"
fi
STORAGE_ROOT="${STORAGE_ROOT:-$ROOT_DIR/storage}"
if [ -f "$BK/document-files.tar.gz" ]; then
  mkdir -p "$STORAGE_ROOT"
  echo "Restoring files to $STORAGE_ROOT"
  tar -xzf "$BK/document-files.tar.gz" -C "$STORAGE_ROOT"
fi
echo "Restore complete from $BK"
