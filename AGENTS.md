# AGENTS.md — OSMIUM Repository Rules & Conventions

## Architecture Rules

1. **Product identity**: **OSMIUM** (`OSM`), tagline *"Your Entire Engineering Ecosystem."*
2. **Primary languages**: TypeScript (web, API, desktop, shared packages) and Python (engineering/QA engine). Do not introduce Rust, Go, Java, or PHP.
3. **Data ownership**: Only the NestJS API (via `@nexora/json-database`) may read/write persistent JSON database files. The Python engine must never modify database files directly.
4. **Python isolation**: Python dependencies live in `apps/python-engine/pyproject.toml` and `.venv` (managed independently from `pnpm`).
5. **Security invariants**:
   - Bind API (`4000`), engine (`8000`), and web (`3000`) to `127.0.0.1` by default.
   - Restrict CORS to localhost origins.
   - Store secrets (GitHub tokens, Groq API key) in the OS credential store / encrypted fallback via `SecretStoreService`, never in plain-text JSON database collections.
   - Keep `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true` in Electron.
   - Never silently discard uncommitted Git changes or run untrusted test code inside the NestJS process.
   - Validate all API inputs with Zod and all Python inputs with Pydantic.
6. **Backward compatibility**: Internal workspace package scopes (`@nexora/*`), Python module (`nexora_engine`), env vars (`OSMIUM_*`), and backup/API service identifiers are intentionally preserved for zero-data-loss compatibility with existing installations and secrets.

## Commands

- Run all services: `node scripts/dev.mjs`
- On Windows PowerShell, prefer `pnpm.cmd` if `pnpm.ps1` does not emit output.
- Build API: `cd apps/api && npx tsc -p tsconfig.build.json`
- Python tests: `apps/python-engine/.venv/Scripts/pytest.exe apps/python-engine/tests`
- Package tests: `npx vitest run` inside `packages/<name>`
