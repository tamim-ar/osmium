# OSMIUM Architecture

**OSMIUM** (`OSM`) is an open-source Developer & QA Operations Platform that brings project management, repositories, Git synchronization, QA management, test automation, monitoring, analytics, and AI-powered engineering assistance into one unified workspace.

## Monorepo Layout

```
osmium/ (workspace folder: osmium)
├── apps/
│   ├── web/             # Next.js 16 App Router UI (port 3000, static export supported)
│   ├── api/             # NestJS 11 API server (port 4000, owns all persistent data)
│   ├── desktop/         # Electron shell "Osmium" (secure preload + IPC + repo discovery)
│   └── python-engine/   # FastAPI service (port 8000, uv managed)
├── packages/
│   ├── config/          # Path resolution, ports, env loader, local-origin checks
│   ├── json-database/   # Atomic JSON storage engine with locks, tx, backups, migrations
│   ├── shared/          # AppError, ErrorCodes, redaction, logger, helpers
│   ├── types/           # Zod schemas & TS types shared across apps
│   └── utilities/       # Pure developer utility functions
├── scripts/             # Workspace automation (setup, dev, api-dev, engine, doctor, clean)
└── docs/                # Architecture, API, DB, security, roadmap, progress docs
```

> **Backward compatibility**: Internal workspace scopes (`@nexora/*`), Python package (`nexora_engine`), environment variables (`OSMIUM_*`), and OS credential service keys (`osmium`) are intentionally kept stable so existing user data, `.env` configs, and DPAPI/Keychain secrets continue working without disruption.

## Runtime Topology

| Service | Host & Port | Responsibility |
| --- | --- | --- |
| Web UI | `127.0.0.1:3000` | OSMIUM UI, TanStack Query state, local dev tools |
| API Server | `127.0.0.1:4000` | Primary data owner, secrets, Git/GitHub, QA, AI, jobs |
| Python Engine | `127.0.0.1:8000` | Pytest, Playwright, HTTPX API testing, Appium, monitoring |
| Desktop Shell | Electron (`Osmium`) | Secure window, folder picker, read-only local repo discovery |
