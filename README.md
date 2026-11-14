# Medical Hub Document Service (workspace baseline)

Independent document service baseline for M5: upload/metadata/versioning/linking/download with private filesystem storage.

## Current build mode
- **AUTH_DISABLED=true** (project directive): build proceeds without authentication; auth/service-to-service enforcement to be integrated across stack later.
- Family/patient access validation against Clinical API is a hook/scaffold pending enforcement.

## Run locally
```bash
npm install
cp .env.example .env  # or use existing .env
DB_PORT=55432 npm run migrate
npm run dev
```
Health: `GET /health` (default `:3334`). OpenAPI: `/openapi.json`, docs UI: `/docs`.

## Verification
```bash
npm run build
npm run contract:validate
DB_PORT=55432 npm run migrate
DB_PORT=55432 npm run test:integration
```

## Backup and restore (bytes + metadata)
- `scripts/backup.sh [out_dir]` — dumps document tables (`documents`, `document_versions`, `document_links`, `document_events`, `schema_migrations`) and archives `storage/documents` into `document-files.tar.gz`.
- `scripts/restore.sh <backup_dir>` — restores SQL dump and extracted document files (review carefully before production use).

Requires `pg_dump`/`psql` and DB env vars (`DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD`). Storage root defaults to `./storage` or `STORAGE_ROOT`.

## CI / Deploy scaffolding
- `.github/workflows/ci.yml` validates build/contract/migration/integration tests with Postgres service.
- `Dockerfile` and `deploy/docker-compose.example.yml` provide baseline container/deploy scaffolding (configure secrets, networking, TLS/ingress, real auth, and backups for production).
