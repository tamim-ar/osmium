# OSMIUM Local JSON Database

OSMIUM uses a dedicated, TypeScript-owned JSON storage engine (`@nexora/json-database`). No external database server is required.

## Safety Guarantees

1. **Atomic writes**: write to a temp file, fsync, and safely rename into place.
2. **Serialized writes & file locking**: in-process serialization plus cross-process lock files with stale-lock detection.
3. **Zod validation**: every collection/document is validated on write and load.
4. **Schema versioning & migrations**: each collection declares `schemaVersion` and optional `migrations`.
5. **Automatic backups & retention**: configurable `maxBackupsPerCollection` and `minIntervalMs`.
6. **Corruption recovery**: corrupt files are quarantined and restored from the latest valid backup.
7. **Transactions**: journal-backed multi-collection transactions with startup recovery.
8. **Diagnostics & integrity checks**: `GET /database/status`, `GET /database/integrity`, `GET /database/export`, and `POST /database/import`.

## Data Directory & Rebrand Safety

- Default directory: OS app data directory (`%LOCALAPPDATA%\Osmium\data` on Windows, preserved for seamless compatibility with existing installations).
- Custom directory configured via `.env`: `OSMIUM_DATA_DIR=../osmium-data` (resolves to `D:\Github\osmium-data`).
- Rebranding to OSMIUM does **not** move, overwrite, or delete any existing user data, secrets, or backups.
- Device wipe / factory reset is available in **Settings → Danger Zone** and requires typing **`RESET OSMIUM`**.
