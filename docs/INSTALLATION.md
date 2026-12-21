# OSMIUM Installation

## Prerequisites

- **Node.js** `>= 20.11` (tested with Node 24)
- **pnpm** `12.x` (`pnpm.cmd` on Windows PowerShell)
- **Python 3** with `apps/python-engine/.venv` (managed via `uv`)
- **Git** CLI (for local repository discovery and sync operations)
- **Docker** (optional, for stronger test worker isolation)

## Steps

1. Install workspace dependencies:
   ```bash
   pnpm.cmd install
   ```
2. Set up the Python engine virtual environment (if not already present):
   ```bash
   cd apps/python-engine
   uv sync
   ```
3. Run diagnostics:
   ```bash
   node scripts/doctor.mjs
   ```
4. Start OSMIUM:
   ```bash
   node scripts/dev.mjs
   ```
