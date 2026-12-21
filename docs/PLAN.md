# OSMIUM — Implementation Plan

> Maintained by OpenCode. Updated as phases complete. See `docs/PROGRESS.md` for status details.

## Product
OSMIUM — Unified Developer & QA Operations Platform ("Your Entire Engineering Ecosystem").
Local-first, TypeScript + Python, local JSON-file database, Next.js + NestJS + Electron + FastAPI, Groq AI.

## Runtime topology (all bound to 127.0.0.1)
| Process | Port | Stack |
| --- | --- | --- |
| Web UI | 3000 | Next.js 16 (App Router, static export for desktop) |
| API | 4000 | NestJS 11 (Express) — owns all persistent data + secrets |
| Python engine | 8000 | FastAPI (uv) — specialized QA/automation/monitoring services |
| Desktop | — | Electron 45 shell, secure preload + IPC |

## Monorepo layout
- `apps/web` — Next.js UI
- `apps/api` — NestJS backend (primary data owner)
- `apps/desktop` — Electron shell + local device agent
- `apps/python-engine` — FastAPI service (uv managed, independent from pnpm)
- `packages/types` — Zod schemas + TS types for every entity and API contract
- `packages/json-database` — JSON storage engine (atomic writes, locks, tx, backups, recovery, migrations, indexes, diagnostics)
- `packages/config` — shared tsconfig / env / path resolution
- `packages/shared` — logger, errors, helpers
- `packages/ui` — shadcn/ui-style component library
- `packages/git-core` — git CLI wrapper (local git operations)
- `packages/github-core` — GitHub REST client + OAuth device flow
- `packages/sync-core` — sync status/risk planner (never discards work)
- `packages/ai-core` — AI provider interface + Groq provider + prompts + redaction
- `packages/testing-core` — Python engine HTTP client + job contracts
- `packages/utilities` — developer utility pure functions

## Phases
- [ ] Phase 1 — Foundation: monorepo, configs, apps skeletons, health checks, docs, baseline tests
- [ ] Phase 2 — JSON database engine: atomic/serialized/locked writes, Zod validation, versioning, migrations, backups, recovery, indexes, transactions, import/export, diagnostics
- [ ] Phase 3 — Core app: navigation, settings, projects, repositories, dashboard, activity, notifications
- [ ] Phase 4 — GitHub integration: device flow + PAT, repo import, branches, commits, PRs, issues, contributors
- [ ] Phase 5 — Desktop & sync: Electron secure shell, discovery, folder mapping, devices/pairing, fetch/pull/push/conflicts, sync safety
- [ ] Phase 6 — QA management: requirements, plans, suites, cases, manual runs, traceability, defects, reports
- [ ] Phase 7 — Python automation: jobs, pytest, Playwright browser checks, HTTPX API testing, Appium integration, artifacts, cancellation
- [ ] Phase 8 — Monitoring: environments, scheduled HTTP/SSL checks, alert notifications, check history
- [ ] Phase 9 — AI: Groq streaming gateway, conversations, explicit context selection, redaction, prompts, failure handling
- [ ] Phase 10 — Final integration: developer tools page, analytics, E2E/UI/security tests, docs, packaging config

## Security invariants
- API and engine bind to 127.0.0.1; CORS restricted to localhost origins.
- Secrets (GitHub token, Groq key, client secret) stored in OS credential store (DPAPI/keychain/secret-tool) with encrypted-file fallback; never in JSON DB.
- All data paths constrained to `<dataDir>`; repo file access constrained to mapped repository roots.
- Test code executes only in the Python engine worker subprocesses (Docker when available, local fallback flagged explicitly), never inside the NestJS process.
- Destructive git/sync actions require explicit confirmation and never discard uncommitted work.
- Zod validation at every API boundary; strict IPC validation in Electron (contextIsolation, sandbox, no nodeIntegration).
