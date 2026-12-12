# Local Development Setup

## Prerequisites

- Python 3.11+ (via conda)
- Node.js (for the Next.js web app)
- Git

## Python Processing Pipeline

### Install

```bash
# Use Python 3.12 — the pinned pandas==2.2.1 ships no wheel for 3.13, so 3.13
# forces a source build that fails on some machines (numpy/meson build step).
conda create -n sspsygene python=3.12
conda activate sspsygene
cd processing
pip install -e .

# R + the two CRAN packages we need for combined-p-value computation. Pinning
# them inside the conda env (rather than relying on system R) avoids
# libgfortran ABI mismatches between hosts. ACAT isn't on conda-forge —
# `sspsygene meta-analysis` installs it from GitHub into a project-local R lib
# on first run.
conda install -c conda-forge r-base r-poolr r-harmonicmeanp
```

### Environment Variables

```bash
# Required by both the Python pipeline and Next.js web app:
export SSPSYGENE_DATA_DIR="$(pwd)/data"
export SSPSYGENE_CONFIG_JSON="processing/src/processing/config.json"
export SSPSYGENE_DATA_DB="$(pwd)/data/db/sspsygene.db"
```

Optional overrides (all default to siblings of `$SSPSYGENE_DATA_DB` or standard locations):

| Variable | Default / Purpose |
|---|---|
| `SSPSYGENE_EXPORTS_DIR` | `<dirname(SSPSYGENE_DATA_DB)>/exports` — static download files (`tables/*.tsv`, `metadata/*.yaml`, `preprocessing/*.yaml`, `all-tables.zip`) |
| `SSPSYGENE_META_DB` | `<stem>-meta.db` sibling of `SSPSYGENE_DATA_DB` — combined-p-value meta-analysis SQLite DB |
| `SSPSYGENE_OVERVIEW_DB` | `<stem>-overview.db` sibling of `SSPSYGENE_DATA_DB` — prod-only collated overview matrix SQLite DB |
| `SSPSYGENE_OVERVIEW_ALL_DB` | `<stem>-all.db` sibling of `SSPSYGENE_OVERVIEW_DB` — dev's all-destinations matrix preview (used by web app when present) |
| `SSPSYGENE_R_CACHE_DIR` | `processing/r-cache/` — content-addressed R meta-analysis result cache |
| `SSPSYGENE_RSCRIPT` | `Rscript` on `PATH` — override `Rscript` binary (forwarded by `sspsygene deploy`) |
| `NEXT_PUBLIC_SSPSYGENE_REGIONS` | unset (off) — build-time flag (`=1`) enabling the `/regions` prototype |

### Load the Database

```bash
# Load all datasets (full production build, ~2–3 min)
sspsygene load-db

# Load a single dataset (fast, for testing)
sspsygene load-db --dataset my-dataset

# Load all datasets but skip index creation (for testing)
sspsygene load-db --no-index

# Fast end-to-end smoke test (~seconds, exercises every pipeline stage)
sspsygene load-db --test
```

The database is written to `$SSPSYGENE_DATA_DB`. The pipeline reads dataset
configs from `data/datasets/*/config.yaml` and gene homology files from
`data/homology/`.

### Separate build DBs (meta-analysis, overview matrix)

`load-db` builds only the dataset DB. Two derived artifacts are built by their
own commands, each into its **own SQLite file** on an independent cadence, so the
main DB stays lean and each can be rebuilt/deployed without a full `load-db`:

```bash
# Combined-p-value meta-analysis -> sspsygene-meta.db (issue #176)
sspsygene meta-analysis

# Collated overview matrix ("red table") -> sspsygene-overview.db (#222)
sspsygene overview-matrix
```

Both read the already-built `$SSPSYGENE_DATA_DB` (ATTACHed read-only, never
mutated) and atomically swap in their own file. The web app ATTACHes each
(`meta.*`, `overview.*`) and degrades gracefully — a missing file just means that
feature isn't materialized yet, never a 500. Their paths default to the `-meta` /
`-overview` siblings of `$SSPSYGENE_DATA_DB`; override with `SSPSYGENE_META_DB` /
`SSPSYGENE_OVERVIEW_DB` (the same variables the web app reads). Deploy them to the
servers with `sspsygene deploy-meta-analysis` / `sspsygene deploy-overview`
(push+pull code, then run the build on each site — no dataset rebuild or restart),
or fold them into a dataset deploy with `sspsygene deploy --load-db
--include-meta-analysis` / `--include-overview-matrix`.

**Both take `prod`-labelled inputs only (#225)**, whichever main DB they read.
Each records the table names that contributed to it, and derives its numbers
from those tables — so run against dev's superset they would carry int-only
names and int-derived statistics into every copy of themselves. Restricting to
`prod` makes each file destination-independent by construction, which is what
lets a promotion copy them verbatim to prod and int instead of re-running the
R jobs per site.

The tradeoff, deliberate: **a dev- or int-only dataset does not appear in
`/most-significant` (even on dev), nor in int's `/matrix`**, so you cannot
preview a dataset's meta-analysis contribution before marking it `prod` in
`deployTo`. On **dev**, `overview-matrix --all-destinations` also builds
`sspsygene-overview-all.db` (never promoted), so dev- and int-only flagged
tables *do* appear on dev's `/matrix`.

Each derived DB records the `build_uuid` of the main DB it came from (#225), and
the web app compares that against the live main DB's to decide whether it has
gone stale. It is a UUID rather than the source file's (mtime, size) because
promotion *copies* these files: `cp` gives the target's main DB a fresh mtime,
which used to mark every correctly-promoted meta DB permanently stale.

**`meta-analysis` skips the work when its inputs are unchanged.** Every
`load-db` mints a new build UUID, so judged by UUID alone the meta DB would go
stale (and need a 10+ minute rebuild) after every dataset build. Instead the
meta DB also records an *input fingerprint* (`meta_analysis_info.input_fingerprint`,
with the per-component breakdown in `input_fingerprint_detail`). When a rerun
computes the same fingerprint, it copies the existing meta DB, re-stamps its
`source_build_uuid` with the new build's, and swaps it back in (same atomic,
group-writable swap as a full build) — seconds, no p-value scans, no R. This is
what `deploy --include-meta-analysis`, `deploy-meta-analysis` and
`promote-dev-to-prod`'s stale-meta refresh all call, so they benefit too.

The fingerprint (`processing/combined_pvalues/fingerprint.py`) covers:

- per meta table, a content hash computed by `load-db` and stored in
  `data_tables.meta_input_hash`: the `id`, p-value and effect columns' values
  and the link tables' `(central_gene_id, id)` pairs — i.e. what landed in the
  DB, so preprocessing / gene-resolution / loader changes are all caught;
- the table catalog the run would use (after the `metaAnalysisAssays`,
  `meta_analysis: false` and prod-destination filters) and the assay list;
- `(id, kind, human_symbol, hgnc_id)` of every gene those link tables reference;
- the HGNC / NIMH / TF reference files used for gene flags;
- a code version: the `combined_pvalues` package, the R script and the meta
  orchestration in `sq_load.py`.

Anything not fingerprintable (a dataset DB built before `meta_input_hash`
existed, or a meta DB from a run where an R job failed) always rebuilds. The R
installation itself (package versions) is *not* fingerprinted — the same
assumption the R result cache makes. `sspsygene meta-analysis --force` (or
`--no-r-cache`, which implies it; `deploy-meta-analysis --force` on the servers)
always rebuilds. The progress lines carry elapsed seconds, so the cost of each
stage of a real rebuild is visible in the log. The overview DB has no such
fingerprint yet — it is cheap to rebuild.

### Fast iteration with `--test`

`sspsygene load-db --test` runs the dataset DB pipeline (every dataset, every
link table, static exports, indexing — does **not** run meta-analysis) but restricts each dataset's rows to
those whose gene-keyed columns *all* intersect a bundled fixture of central
genes (top-100 target Fisher + top-100 perturbed Cauchy + perturbed-side
genes from any small perturb-screen link table), then caps each unique
gene-key combination to 200 rows. AND semantics across columns keeps pair
tables tractable; the per-group cap prevents any one (perturbation, target)
combo or any one gene's per-cell-type/age repeats from bloating the build.
Useful for shaking out loader/schema changes end-to-end in ~30 s instead of
2–3 min.

The fixture is `processing/src/processing/test_fixture_genes.json` (committed).
Regenerate it from a current full build with:

```bash
processing/.venv-claude/bin/python processing/scripts/build_test_fixture.py
```

`--test` is orthogonal to `--no-index` — combine as needed. Datasets whose
tables have empty `gene_mappings` (pure metadata) pass through unfiltered.

## Web Application

### Install and Run

```bash
cd web
npm ci

# Development server (hot-reload)
npm run dev

# Production build
npm run build
npm start
```

The web app reads `SSPSYGENE_DATA_DB` to find the SQLite database. It opens
the database in read-only mode.

Visit `http://localhost:3000` after starting the dev server.

**Brain-region navigator (`/regions`) is off by default.** It is a discussion
prototype: the page and its APIs (`/api/region-genes`, `/api/gene-regions`)
return 404, and the header link is hidden, unless the build sets
`NEXT_PUBLIC_SSPSYGENE_REGIONS=1` (see `web/lib/features.ts`). The value is
fixed at build time, so set it before `npm run dev` / `npm run build`. Deployed
instances don't set it.

### Database auto-reload

The web process auto-detects when the SQLite database has been rebuilt. On
every request, [web/lib/db.ts](../web/lib/db.ts) runs a cheap `statSync` and
compares the file's inode, mtime, and size against its cached values. When
any of these change (e.g. after the Python `load-db` pipeline atomically
swaps in a new `.db` file via `Path.replace()`), the process closes the old
handle and opens the new file — no service restart needed.

This means wranglers updating data just run `sspsygene load-db` on the
server with the right env vars — no restart, no sudo.

## Testing

There is no CI. The contract is `scripts/test.sh` — run it before you push.

```bash
scripts/test.sh             # fast suites (default) — always safe to run
scripts/test.sh all         # everything, including e2e and db
scripts/test.sh python      # ruff + pyright + pytest unit (incl. repo integrity)
scripts/test.sh web         # eslint + tsc --noEmit + vitest + palette check
scripts/test.sh e2e         # playwright (needs a dev server on :3000)
scripts/test.sh db          # quick sanity check of the built DB
```

The script fails fast: it stops at the first failing suite and prints the
exact one-liner to re-run just that suite.

### What's in each suite

| Suite       | What runs                                              | Time    | Prereqs |
|-------------|--------------------------------------------------------|---------|---------|
| `python`    | `ruff check` + `pyright` + `pytest processing/tests` (excl. `built_db`, incl. `test_repo_integrity.py`) | ~10–20s | `data/homology/` payload (or `$SSPSYGENE_TEST_HOMOLOGY_DIR`); `ruff` & `pyright` (`pip install -e ".[dev]"`) |
| `web`       | `npm run lint` (ESLint) + `tsc --noEmit` + `vitest run` + `scripts/check-palette.ts` | ~10–15s | `web/node_modules/` (run `npm ci` once) |
| `e2e`       | `playwright test` (against `:3000`, or `$E2E_BASE_URL`) | ~30s   | dev server on `:3000` (`cd web && npm run dev`), or set `E2E_BASE_URL=https://...` to drive a deployed instance (use `~/.netrc` / credentials for `dev`/`int`) |
| `db`        | `pytest processing/tests/built_db` — every dataset table and link table exists and is non-empty, `central_gene` is non-empty | ~1s | `data/db/sspsygene.db` (`sspsygene load-db`), or `$SSPSYGENE_DATA_DB` |
| `fast`      | `python` + `web`                                       | ~30s    | union of above |
| `server`    | everything except `e2e` (`python` + `web` + `db`; skips `ruff`/`pyright` with a warning if absent from the server conda env — install `pip install -e ".[dev]"` in `psygene`'s `sspsygene` env to enable them) | ~30s    | built DB. Used by `sspsygene deploy --run-tests` on psygene, where playwright browsers aren't installed. |
| `all`       | everything                                             | ~50s    | dev server + built DB |

The `e2e` suite deliberately does **not** spawn its own dev server — it
probes `localhost:3000` and refuses with a clear message if nothing
answers, so it doesn't fight whatever you have running. Same idea for
`db`: it refuses if the SQLite file is missing rather than letting
pytest crash deep inside a fixture.

### When to run what

- **Before every commit:** `scripts/test.sh` (fast). If you only touched
  Python, `scripts/test.sh python` is fine; same for `web`.
- **Before merging UI-touching changes:** also `scripts/test.sh e2e` —
  type checks and unit tests don't catch render or routing regressions.
- **Before merging dataset-preprocessing changes** (anything under
  `data/datasets/*/preprocess.py`, `processing/src/processing/preprocessing/`,
  or the `load-db` pipeline): rebuild the DB, then `scripts/test.sh db`
  to confirm no table came out empty.
- **Before deploys:** `scripts/test.sh all`.

### Why there's no CI

Deliberate. The team is small (one full-time developer, a few wranglers),
the repo is public so cost isn't the issue — the reason is operational
simplicity: one entry point on the developer's machine is easier to
reason about than a separate CI environment that has to mirror local
setup (Python venv, R, payload data, the gitignored homology files).

If we ever want CI, `scripts/test.sh` is already the contract: a single
GitHub Actions workflow that checks out the repo, restores the venv and
homology payload, and calls `scripts/test.sh` is all that's needed.

## Deployment

Three independent server instances run on psygene, each with its own code
checkout and database on `/hive`:

| Instance | URL | Auth | Directory |
|----------|-----|------|-----------|
| **Internal** | https://psypheno-int.gi.ucsc.edu | Apache HTTP basic auth (`curl -n` / `~/.netrc`) | `sspsygene_website_int` |
| **Dev** | https://psypheno-dev.gi.ucsc.edu | Apache HTTP basic auth (`curl -n` / `~/.netrc`) | `sspsygene_website_dev` |
| **Production** | https://psypheno.gi.ucsc.edu | Public | `sspsygene_website` |

Two deployment paths:

- **From your laptop (preferred):** `sspsygene deploy` orchestrates
  `git push`, remote `git pull` on `psygene` (SSH proxy-jumped via `-J hgwdev`),
  optional `load-db`, optional preprocessing rerun, optional `npm ci` +
  `npm run build` (only with `--build`), and an optional kill-to-respawn web
  restart on `psygene` (implicit with `--build`, otherwise off). The three
  instances are independent (dev stages prod's public datasets; int is a parallel
  site for embargoed data); when multiple `--instances` are passed they're
  iterated in dev→int→prod order for log clarity, but they don't gate each
  other.

  **Prerequisite (one-time, per psygene user):** miniconda/anaconda must
  be installed at one of the standard paths the deploy script's `CONDA_INIT`
  looks for (including `$HOME/miniconda3/`, `$HOME/anaconda3/`, `/opt/conda/`,
  or a custom location). The first candidate with `etc/profile.d/conda.sh` is
  sourced; if your install lives elsewhere, either symlink it into
  `$HOME/miniconda3` or add your path to `CONDA_INIT` in
  [processing/src/processing/deploy.py](../processing/src/processing/deploy.py).
  Within that env, you need a conda env named `sspsygene` with the same
  Python + R packages as the local install (see *Install* above).
  It works for both data-only updates (`--load-db` and/or `--preprocess`,
  no service restart needed because the web process auto-detects DB
  inode/mtime changes) and code deploys (`--build`, which implies a
  service restart so the new build ID is served). Examples:
  - `sspsygene deploy --instances dev --load-db` — push + pull on dev +
    rebuild dev DB. **This is the wrangler default flow.** No `npm run
    build`, no restart.
  - `sspsygene deploy --instances dev --preprocess --load-db` — also
    re-run each dataset's `preprocess.py` on dev before rebuilding (use
    when a `preprocess.py` change has landed and cleaned data files on
    the server are stale).
  - `sspsygene deploy --instances dev --build` — pull + `npm ci` +
    `npm run build` + restart the web service. Use only when JS/TS code
    under `web/` has changed. Wranglers don't typically run this — leave
    it to whoever is touching the web/ code.

  **Why `--build` is off by default:** `npm run build` mints a fresh
  Next.js build ID; without a follow-up restart the running service
  keeps serving HTML that references the OLD build ID's manifest files,
  which the new build just overwrote on disk, producing 404s on
  `_buildManifest.js` and a stuck "Loading…" UI. The implicit restart
  is what avoids that, and the restart only works cleanly for the user
  who owns the systemd unit (currently `jbirgmei`) — so the safe
  default for wranglers is to not touch the build at all.

  See the CLI reference below and the wrangler-facing recipe in
  [adding-datasets.md](adding-datasets.md) → Step 7.

- **Pulling data files (fresh machine):** the inverse problem. A local
  `load-db` needs both the shared/global gene-reference inputs (homology
  tables under `data/homology/`) and each dataset's gitignored data
  payloads — none of which travel through `git pull`. `sspsygene pull-data`
  rsyncs the missing ones **down** from a reference instance (dev by
  default), without overwriting anything you have locally. Run it once on a
  new checkout (and again any time `load-db` reports a missing file);
  `--dataset NAME` limits the per-dataset pull, `--no-shared` skips the
  homology inputs. It's the pull-direction mirror of `push-data`.

- **Pushing data files:** the server-side `git pull` only carries tracked
  files, so a dataset's gitignored data payloads (raw downloads + cleaned
  `<table>.tsv`) must be pushed separately with `sspsygene push-data
  <name> --instance dev` *before* the deploy's `load-db`, or that load-db
  fails on a missing `in_path`. `push-data` pushes only the gitignored
  files (so the server git tree stays clean), creates the remote dir if
  missing, and preserves group-write. The usual wrangler sequence is
  `git push` → `sspsygene push-data <name> --instance dev` → `sspsygene
  deploy --instances dev --load-db`, all from the laptop.

- **Manually on the server (fallback):** SSH to psygene, `cd` into the
  target site's directory, set the `SSPSYGENE_*` env vars for that site,
  and run `sspsygene load-db`. The web process auto-detects the new DB
  file, no restart. Use this when `sspsygene deploy` isn't available or when
  you want to do exactly one step and nothing else.

- **Promote dev's build to prod or int (no rebuild):** once dev serves a build
  you've verified, `sspsygene promote-dev-to-prod` updates int and then prod
  (`promote-dev-to-int` updates int alone), deriving each DB from dev's and
  swapping it in.

  Since #225 the dataset DB is **built once, on dev**. dev holds every dataset;
  each other instance's DB is a *subset* of it, restricted to the datasets
  whose `deployTo` names that instance. A promotion:

  1. checks dev's build is complete for the destination — the exact set of
     tables its labels call for, not merely "non-empty" — and that dev's meta
     and overview DBs were computed from the *current* main-DB build. If either
     is stale (`load-db` was re-run on dev without `deploy-meta-analysis` /
     `deploy-overview`) or missing, the promotion rebuilds it on dev first
     (`sspsygene meta-analysis` / `overview-matrix` — slow, the meta-analysis
     runs R). If both are current, nothing is rebuilt;
  2. runs `subset-db` on dev to derive the destination's main DB (which
     verifies its own output before writing it);
  3. copies that file plus dev's `sspsygene-meta.db` and
     `sspsygene-overview.db` into the target's db dir as `.new` siblings;
  4. verifies the staged main DB (against the staged meta/overview DBs it will
     be served beside), keeps the live files as `<name>.prev` hardlinks, then
     renames all three back-to-back;
  5. verifies again on the target, after the swap — and if that fails, restores
     the `.prev` files, so the target goes back to what it served before.

  The `.prev` files stay after a successful promotion as a manual rollback
  (`mv -f sspsygene.db.prev sspsygene.db`, likewise for `-meta` / `-overview`)
  and are replaced by the next promotion.

  The meta and overview DBs are copied **verbatim** rather than subsetted: both
  are computed from `prod`-labelled inputs only, so the same bytes are correct
  on every instance, and a per-site rebuild would miss the entire R cache
  (which keys on the p-value bytes).

  dev and the targets share the `/hive` filesystem, so the copy is a local
  `cp` + `mv` — no cross-host rsync. **No restart needed** (the web process
  re-opens on the new inode, exactly as after `load-db`), which makes it
  multi-user-safe — unlike `deploy --restart`, it has no systemd/kill
  interaction. It runs from a laptop (SSHes into psygene) or directly on
  hgwdev/psygene (`--local`, or auto-detected by whether the `/hive` trees are
  visible locally). `--no-meta-analysis` copies only the main DB; `--dry-run`
  previews without writing.

  On any destination-check failure the promotion **aborts, leaves the target
  untouched, and exits non-zero** with a banner naming the offending datasets
  and where each was found. There is no `--force` and no partial promote.

  **dev is the only site that builds.** `sspsygene deploy --load-db` (or
  `--preprocess`) against int or prod is refused outright: an in-place rebuild
  would need that site's checkout to hold every dev dataset's gitignored
  payloads, and would bypass the destination check. A code-only deploy
  (`--build`, no DB rebuild) is unaffected — promotion moves DBs, not code.

- **Check any instance's DB at any time:**

  ```bash
  sspsygene verify-destination \
      /hive/groups/SSPsyGene/sspsygene_website/data/db/sspsygene.db \
      --destination prod
  ```

  Re-reads `deployTo` from the checkout's `data/datasets/*/config.yaml`,
  cross-checks it against the DB's own `dataset_destinations`, asserts set
  equality in both directions, and deny-scans every place a table name can
  hide — including the member list inside `all-tables.zip`. Exits non-zero on
  any finding.

## CLI Reference

```
sspsygene [--log-level LEVEL] [--log-file PATH] COMMAND

Commands:
  load-db                            Load/rebuild the database
    --dataset TEXT                     Load only this dataset
    --no-index                         Skip index creation
    --skip-gene-descriptions           Skip gene description copying
    --skip-missing-datasets            Skip missing input files
    --export-only                      Skip the DB rebuild; only regenerate the
                                         static download files in `exports/` and
                                         `export_files` metadata for the existing DB
    --test                             Restrict to bundled top-genes fixture

  meta-analysis                      Compute combined p-values into sspsygene-meta.db
    --no-index                         Skip index creation
    --no-r-cache                       Bypass processing/r-cache/ (implies --force)
    --force                            Rebuild even when inputs are unchanged

  overview-matrix                    Materialize the overview matrix into sspsygene-overview.db
    --no-index                         Skip index creation
    --min-sig-groups INT               Minimum distinct perturbed groups for an
                                         expanded sub-column (default: 2)
    --all-destinations                 Include dev/int-only flagged tables and
                                         write sspsygene-overview-all.db

  deploy                             Deploy to prod, dev, and internal sites
    --instances dev,int,prod           Comma-separated subset of instances
                                         (order ignored; iterated in
                                         dev→int→prod order). Note: the three
                                         sites are independent (dev stages
                                         prod; int is a parallel site for
                                         embargoed data), not a staging chain.
                                         Default: all three.
    --load-db                          Rebuild DB during deploy. dev only —
                                         REFUSED for int/prod, which get their
                                         DBs by promotion (#225).
    --preprocess                       Re-run each dataset's preprocess.py
                                         on the selected sites before load-db
    --run-tests                        After each site's build/load-db,
                                         restart (if requested), then run
                                         `scripts/test.sh server` on psygene
                                         (python + web + db) followed by
                                         `scripts/test.sh e2e` LOCALLY against
                                         that site's URL. Hard-aborts on the
                                         first failure.
    --no-push                          Skip git push
    --allow-undeployed-commits         Deploy main even when local HEAD has
                                         commits not pushed to DEPLOY_REPO
    --build / --no-build               Run `npm ci` + `npm run build`
                                         on each selected site. Default OFF.
                                         Pass --build only when JS/TS under
                                         web/ has changed. Implies --restart.
    --restart / --no-restart           Kill-and-respawn the npm processes for
                                         the selected instances. Default
                                         tracks --build (on if building, off
                                         otherwise). Only works for the user
                                         whose systemd unit owns the npm
                                         process — currently jbirgmei. Other
                                         wranglers' restart silently no-ops.
    --include-meta-analysis            After load-db, also run
                                         `meta-analysis` on each selected
                                         site (= `deploy-meta-analysis`).
                                         Default OFF; slow (R).
    --include-overview-matrix          After load-db, also run
                                         `overview-matrix` on each selected
                                         site, plus dev's all-destinations
                                         preview (= `deploy-overview`).
                                         Default OFF.

  deploy-meta-analysis               Refresh sspsygene-meta.db on psygene sites
    --no-push                          Skip local git push
    --allow-undeployed-commits         Deploy main even with unpushed HEAD commits
    --instances dev,int,prod           Comma-separated subset of instances
    --no-r-cache                       Bypass server R meta-analysis cache
    --force                            Rebuild even when inputs are unchanged

  deploy-overview                    Refresh sspsygene-overview.db on psygene sites
    --no-push                          Skip local git push
    --allow-undeployed-commits         Deploy main even with unpushed HEAD commits
    --instances dev,int,prod           Comma-separated subset of instances
    --min-sig-groups INT               Expanded-column eligibility floor (default: 2)

  subset-db                          Derive an int/prod dataset DB from the
                                       dev superset (#225). Fail-closed: builds
                                       a fresh DB holding only the datasets
                                       whose deployTo names the destination,
                                       then verifies it. Never re-reads raw
                                       data or re-runs gene resolution.
    --destination int|prod             Required.
    --from PATH                        Source DB. Default: SSPSYGENE_DATA_DB.
    --to PATH                          Output. Default: a `-<destination>`
                                         sibling of the source.
    --config-root PATH                 Dataset configs to cross-check against.
                                         Default: <SSPSYGENE_DATA_DIR>/datasets.
    --no-verify                        Skip the destination check. Debugging
                                         only — never for a build to promote.

  verify-destination DB              Check a DB contains exactly what its
                                       destination allows (#225). Independent
                                       of the build: re-reads deployTo from the
                                       checkout's configs, cross-checks the
                                       DB's dataset_destinations, asserts set
                                       equality both ways, and deny-scans every
                                       place a table name can hide (including
                                       inside all-tables.zip). The -meta and
                                       -overview siblings are held to the
                                       prod-only rule on every instance. Exits
                                       non-zero on any finding.
    --destination dev|int|prod         Required.
    --config-root PATH                 Source of truth for deployTo.
                                         Default: <SSPSYGENE_DATA_DIR>/datasets.

  promote-dev-to-prod                Derive prod's DB from dev's build and swap
  promote-dev-to-int                   it in — subset, verify, copy main +
                                       -meta + -overview, verify, atomic swap,
                                       verify again. No rebuild, no restart.
                                       The only way onto prod or int. Runs from
                                       a laptop (SSH) or on hgwdev/psygene
                                       (--local). Aborts and leaves the target
                                       untouched on any finding; no --force.
                                       (issues #178, #225)
    --include-meta-analysis /          Also copy sspsygene-meta.db. ON by
      --no-meta-analysis                 default (keeps the target's meta
                                         consistent with the promoted main DB);
                                         skipped with a warning if dev has none.
                                         sspsygene-overview.db is copied
                                         whenever dev has one.
    --local / --ssh                    Force local (on /hive host) vs SSH (from
                                         a laptop). Default: auto-detect.
    --dry-run                          Preview without writing.

  pull-data                      Pull the gitignored files load-db needs
                                       DOWN from a server instance: the
                                       shared/global gene-reference inputs
                                       (homology tables under data/homology/)
                                       plus per-dataset raw + cleaned data.
                                       Missing-files-only by default (never
                                       clobbers local edits). The pull-
                                       direction mirror of push-data.
    --dataset TEXT                     Pull only this dataset (+ shared
                                         inputs). Default: every local dataset.
    --instance dev|int|prod            Reference instance. Default: dev
                                         (a superset of int/prod).
    --host TEXT                        SSH host to read /hive (default
                                         hgwdev; 'psygene' proxy-jumps).
    --shared / --no-shared             Include the shared homology inputs.
                                         Default: shared.
    --overwrite                        Also refresh files already present
                                         locally. Default: missing-only.
    --dry-run                          Preview without writing.

  push-data DATASETS...          Push the gitignored data payloads of
                                       the named dataset(s) up to a server
                                       instance (the push-direction mirror
                                       of pull-data). Copies ONLY gitignored
                                       files (config.yaml/preprocess.py
                                       arrive via git pull), creates the
                                       remote dir if missing, and preserves
                                       group-write. At least one name is
                                       required (no implicit "all").
    --instance dev|int|prod            Target instance. Default: dev.
    --host TEXT                        SSH host to write /hive (default
                                         hgwdev; 'psygene' proxy-jumps).
    --dry-run                          Preview without writing.

  preprocess                         Run dataset preprocess.py scripts locally
    --dataset TEXT                     Run only this dataset's preprocess.py
    --all                              Run for every dataset that has one (default:
                                         only datasets missing an in_path file)
    --max-workers INT                  Parallel worker count (default: 8)
    --dry-run                          List datasets without running

  restart INSTANCES...               Restart web server(s) directly on psygene
                                       (dev, int, and/or prod)

  e2e-deployed INSTANCE              Run playwright e2e tests locally
                                       against a deployed instance
                                       (dev | int | prod). Sets
                                       E2E_BASE_URL and delegates to
                                       scripts/test.sh e2e. No ssh / no
                                       rebuild. Useful for spot-checking a
                                       site without re-deploying.

  load-gene-descriptions             Build gene_descriptions.db from NCBI data

  run-llm-search YAML_FILE           Run parallel LLM gene searches from YAML job
    --max-workers INT                  Concurrent agent limit
    --model TEXT                       Model name (sonnet, opus, etc.)
    --max-budget TEXT                  Max USD budget per agent run
    --timeout INT                      Per-gene timeout in seconds
    --dry-run                          Print queue/skip info without running
```

## Structured Markdown / LLM & QA Endpoints

Every major page supports structured Markdown output via `?format=md` (or `?format=markdown` / `?format=text`) or HTTP content negotiation (`Accept: text/markdown`), backed by `/api/text/*` and indexed at `/llms.txt`:

- `GET /llms.txt` — Discovery index of all Markdown & JSON endpoints, table/gene counts, and DB freshness status.
- `GET /api/text/dataset` (or `/full-datasets?format=md`) — Catalog of all loaded tables (`deployTo`, assay, species, row counts, stats columns, matrix status). Add `?table=<TABLE>` for a full table dossier (metadata, link coverage, statistical column profiles, `fieldLabels` coverage, and top rows).
- `GET /api/text/gene?gene=<SYMBOL>` (or `/?gene=<SYMBOL>&format=md`) — Gene report across human/mouse orthologs (overview matrix summary, perturbed vs. measured breakdown, effect ranges, and top hits per table).
- `GET /api/text/matrix` (or `/matrix?format=md`) — Overview matrix modalities, included tables, readout counts, and optional `?gene=<SYMBOL>` slice.
- `GET /api/text/publications` (or `/publications?format=md`) — Publications grouped by DOI plus unpublished tables without a DOI.
- `GET /api/text/regions` (or `/regions?format=md`) — Brain Region View coverage across human and mouse views.
- `GET /api/text/audit` — Automated live QA report checking every loaded table and derived DB (0-row tables, invalid/out-of-range p-values or FDRs, all-null/constant effects, missing link tables, `fieldLabels` gaps, missing `export_files`, and stale `-meta.db` / `-overview.db` builds; supports `?table=<TABLE>` and `?problemsOnly=1`).
