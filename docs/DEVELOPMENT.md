# OSMIUM Development Guide

## Environment Variables

Internal `OSMIUM_*` env var names are preserved for backward compatibility with existing `.env` files and installations.

| Variable | Default | Description |
| --- | --- | --- |
| `OSMIUM_DATA_DIR` | OS app data dir | Local data directory (currently `../osmium-data` → `D:\Github\osmium-data`) |
| `OSMIUM_API_PORT` | `4000` | Port for NestJS API |
| `OSMIUM_ENGINE_PORT` | `8000` | Port for FastAPI Python engine |
| `OSMIUM_ENGINE_URL` | `http://127.0.0.1:8000` | Python engine URL used by API |
| `OSMIUM_WEB_PORT` | `3000` | Port for Next.js web UI |
| `OSMIUM_DISABLE_SCHEDULER` | unset | Set to `1` to disable background monitoring ticks |
| `GROQ_API_KEY` | unset | Optional env fallback for Groq AI |
| `OSMIUM_GITHUB_CLIENT_ID` | unset | Optional GitHub OAuth App Client ID for Device Flow login |

## Running Locally

```powershell
node scripts/dev.mjs      # starts engine (8000) + API (4000) + web (3000)
pnpm.cmd dev:desktop      # starts Electron desktop shell ("Osmium")
```
