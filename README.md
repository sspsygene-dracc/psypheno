# SSPsyGene Data Website

A web platform for exploring neuropsychiatric genetics data from the
[SSPsyGene consortium](https://sspsygene.ucsc.edu/) at UCSC. Integrates differential
expression, perturbation screens, phenotype annotations, and curated databases
into a searchable gene-centric interface.

**Live site:** https://psypheno.gi.ucsc.edu/

## Repository Structure

```
data/
  datasets/     Per-dataset configs and preprocessing scripts (data files are gitignored)
  homology/     Gene homology mapping files (HGNC, MGI, ZFIN, Alliance; gitignored)
  db/           Generated SQLite databases (`sspsygene.db`, `-meta.db`, `-overview.db`) and `exports/` (not in git)
processing/     Python pipeline — loads datasets and derived DBs into SQLite (Click CLI)
web/            Next.js web application (React, TypeScript, better-sqlite3)
docs/           Documentation
```

## Documentation

| Document | Description |
|----------|-------------|
| [Adding Datasets](docs/adding-datasets.md) | Step-by-step guide for data wranglers adding new datasets |
| [Server Architecture](docs/server-architecture.md) | Production/dev/internal server instances and deployment |
| [Local Development](docs/development.md) | Setting up and running the project locally |

## Quick Start

```bash
# Install Python pipeline (use Python 3.12: pinned pandas==2.2.1 has prebuilt wheels
# for 3.12; pyproject.toml allows >=3.11)
conda create -n sspsygene python=3.12 && conda activate sspsygene
cd processing && pip install -e . && cd ..

# Set environment variables
export SSPSYGENE_DATA_DIR="$(pwd)/data"
export SSPSYGENE_CONFIG_JSON="processing/src/processing/config.json"
export SSPSYGENE_DATA_DB="$(pwd)/data/db/sspsygene.db"

# Pull gitignored homology files and dataset payloads (fresh checkout)
sspsygene pull-data

# Build the 3-DB architecture + static exports, then start the web app
sspsygene load-db           # -> sspsygene.db + exports/
sspsygene meta-analysis     # -> sspsygene-meta.db (combined p-values; optional)
sspsygene overview-matrix   # -> sspsygene-overview.db (overview matrix; optional)
cd web && npm ci && npm run dev
```

## Testing and Linting

Run the canonical local check script before pushing:

```bash
./scripts/test.sh           # fast: Python (ruff, pyright, pytest) + Web (eslint, tsc, vitest, palette check)
./scripts/test.sh all       # fast + Playwright e2e (requires dev server on :3000) + built-DB check
```

See [docs/development.md](docs/development.md) for full setup, 3-DB architecture, and testing instructions.
