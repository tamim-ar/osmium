# OSMIUM Progress Log

## 2026-12-21 — Global Rebrand to OSMIUM

- Rebranded all user-facing identity from **OSMIUM** to **OSMIUM** (`OSM`), tagline *"Your Entire Engineering Ecosystem."*
- Created minimal geometric **O** SVG logo (`apps/web/public/osmium-logo.svg`, `docs/assets/osmium-wordmark.svg`) and React component (`apps/web/src/components/logo.tsx`).
- Updated Web UI (`layout.tsx`, `shell.tsx`, `providers.tsx`, `page.tsx`, `repositories/page.tsx`, `automation/page.tsx`, `tools/page.tsx`, `settings/page.tsx`), Desktop shell (`main.ts`, `package.json`), API (`main.ts`, `settings.service.ts`, `database-admin.controller.ts`, `ai-prompts.ts`, `github.service.ts`, `repositories.service.ts`, `sync.service.ts`), Python engine (`main.py`, `pyproject.toml`), scripts (`setup.mjs`), root `package.json`, `README.md`, `AGENTS.md`, and all `docs/*.md`.
- Updated device wipe confirmation phrase to **`RESET OSMIUM`**.
- Updated theme localStorage key to `osmium-theme` with backward-compatible read fallback to `osmium-theme`.
- Preserved all existing user data in `D:\Github\osmium-data`, OS DPAPI secrets, internal `@osmium/*` workspace scopes, `osmium_engine` Python module, `OSMIUM_*` env vars, API contracts, and Electron IPC channel names for zero breaking changes.
