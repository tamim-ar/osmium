# OSMIUM Security Model

- **Localhost binding**: API (`127.0.0.1:4000`), Python engine (`127.0.0.1:8000`), and Web UI (`127.0.0.1:3000`) bind to loopback only by default.
- **CORS restriction**: Only local origins (`localhost`, `127.0.0.1`, `[::1]`) are allowed.
- **Secrets protection**: GitHub OAuth tokens, Groq API keys, and API testing secret references are stored via `SecretStoreService` (OS DPAPI / Keychain / secret-tool with encrypted fallback), never in plain-text JSON database collections.
- **Device wipe / factory reset**: `POST /settings/factory-reset` (Settings → Danger Zone) requires typing **`RESET OSMIUM`** exactly, clears all OS-stored secrets, empties all database collections, deletes backups/logs/attachments/temp files, and rotates `pairingSalt`.
- **Input/output validation**: Zod validation on every NestJS boundary; Pydantic validation on every FastAPI boundary.
- **Safe test execution**: Untrusted test code runs inside isolated Python engine worker subprocesses, never inside the NestJS process.
- **Sync safety**: Destructive Git/sync actions check working-tree state and require explicit `confirm=true`.
- **Electron security**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, allowlisted IPC channels, validated folder/URL inputs.
