# Exoplanet Citation Atlas

A value-added catalog built on the NASA Exoplanet Archive: we audit and enrich it
(binaries, Gaia, debris disks, satellites, citations) with provenance on every
value. The audience is researchers. Optimize for sourced data, not marketing.

## Layout

- `etl/`: Python ETL (extract → load → dbt → diff → publish), enrichment
  scripts, `schema.sql`, and numbered SQL migrations in `etl/migrations/`
- `etl/transform/`: dbt project
- `api/`: FastAPI (`index.py` endpoints, `models.py` response models)
- `web/`: React + Vite + react-three-fiber (3D scene, VR via `@react-three/xr`)
- `docs/data_quality_checks.md`: open/resolved data-quality issues
- `docs/citation_enrichment_playbook.md`: local and gitignored; never commit it

## Commands

- `make api`: FastAPI on :8000. `make web`: Vite on **:5550** (not 5173)
- `make test` / `pytest`, `ruff check .`, `cd web && npm run typecheck`
- Credentials live in `.env` and are loaded by the Makefile. Never read it.

## Database and migrations: the user applies, Claude prepares

- Never run `psql`, apply migrations, or run ETL steps that write to Neon or R2
  (`make load|extract|diff|pipeline|dbt-run|enrich-gaia`, `python -m etl.enrich_*`,
  `seed_*`, `backfill_*`). Write the file, verify it, and paste the command for
  the user. A hook in `.claude/settings.json` enforces this.
- Need data from the DB? Write the SELECT and ask the user to run it.
- Before drafting an INSERT into `binary_companions` (or any curated table),
  share a SELECT of the host's existing rows first. Designation conventions
  differ between migration eras.
- Migrations: `etl/migrations/NNN_short_slug.sql`, next free number. Open with a
  header comment saying what changes, why, and the source (see
  `129_discovery_change_reflinks.sql`). One complete migration per topic:
  gather and verify the full candidate set first, no partial passes with
  follow-ups.
- Prefer a new, properly modeled table over patching values into a general one.

## Data and citation rules

- Every value rendered in the UI needs a UI-visible citation. A bibcode in a SQL
  comment does not count: it must flow through the DB → `api/models.py` →
  endpoint → `web/` component. This applies to existing values too.
- Chase the primary source. Do not settle for a secondary or review citation.
- Measured data or a cited model only. Do not stack estimates on estimates;
  leave gaps visibly unknown.
- For literature deep dives: identify the paper, then the user pastes the
  tables. Do not draft values from abstracts.

## Writing and UI

- No em dashes, anywhere (copy, comments, docs, commit messages). A hook flags
  new ones; the existing ones in the repo predate the rule.
- User-facing comparisons are to Earth only, never other solar-system bodies.
- Don't cap prose width at ~60-70ch; let it use the content column.
- 3D: orbits use true linear AU scale (zoom handles dynamic range, no log
  compression). Brown, white and red dwarf companions render as full stars.
- Visuals are data-driven only; no stock imagery.
