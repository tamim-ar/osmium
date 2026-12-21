# OSMIUM Roadmap

## Completed Core Milestones

- Monorepo foundation (`packages/config`, `packages/shared`, `packages/types`, `packages/utilities`, `packages/json-database`)
- Local JSON database engine with atomic writes, locking, Zod validation, backups, recovery, migrations, transactions, diagnostics
- NestJS API covering projects, repositories, git, GitHub OAuth Device Flow + PAT, sync, devices, QA management, defects, environments, attachments, jobs, API testing, Groq AI, database admin, activity, notifications, secrets, settings, factory reset, health
- FastAPI Python engine (Pytest, Playwright, HTTPX API testing, Appium, monitoring, log analysis, reporting)
- Next.js 16 web UI across all 13 workspace sections with OSMIUM geometric `O` logo and light/dark themes
- Electron secure desktop shell (`Osmium`) with folder picker and read-only local repository discovery
- Global rebrand to **OSMIUM** (`OSM`) preserving all existing user data and internal compatibility

## Future Enhancements

- Rich inline create/edit forms for QA entities, defects, and environments in the web UI
- Live streaming chat UI for Groq AI assistant with file-context picker
- Postman collection import/export UI inside API Testing
- Desktop tray integration, auto-launch helper processes, and installer packaging (`electron-builder`)
- Optional safe storage-directory migration helper (`osmium-data` → `osmium-data`) with automatic backup
- Full Playwright E2E test suite against live API + web UI
