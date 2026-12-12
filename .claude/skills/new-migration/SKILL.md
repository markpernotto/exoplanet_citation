---
name: new-migration
description: Write a new numbered SQL migration in etl/migrations/ for the Exoplanet Citation Atlas, with the house header, idempotent SQL, a verification block for the user to run, and a check that every value it adds reaches the UI with a visible citation. Use whenever a change needs a migration (new data rows, new table or column, a data fix, a citation seed).
---

# New migration

The user applies every migration and runs every query themselves. That is a
deliberate practice that keeps them in the data, not a formality. Never run
psql, never connect to the database, never run ETL steps that write. A hook
blocks these anyway. Your job is to hand over a file and a verification block
that are ready to run.

## 1. Scope it before writing

- **One migration per topic, complete.** Gather and verify the full candidate
  set first. Do not ship a partial pass with "follow-up later" notes.
- **Check existing rows first.** For any curated table (`binary_companions`
  especially: designation conventions differ between migration eras, literal
  Aa/Ab/Ba/Bb on the cb_flag seeds vs A/B/C/D on 070-079 and 098), write a
  SELECT of what already exists for the host(s) and ask the user to run it.
  Wait for the result before drafting INSERTs.
- **Right table over quick patch.** If the data is a new kind of thing, propose
  a new, properly modelled table (see `126_planet_satellites.sql` for the
  reasoning style) instead of squeezing it into a general table. Ask the user
  before creating a table.
- **Measured data or a cited model only.** No estimates derived from other
  estimates. Leave unknowns as NULL.

## 2. Number and name

- Next free number: `ls etl/migrations | tail -3`, then add one. Three digits.
- Name: `NNN_short_snake_slug.sql`, describing the change, e.g.
  `124_betpic_d_enrichment.sql`, `129_discovery_change_reflinks.sql`.

## 3. Header comment (required)

Model it on `126_planet_satellites.sql` and `129_discovery_change_reflinks.sql`:

```sql
-- NNN_slug.sql
-- One line: what this migration does.
--
-- Primary source: Author, Author, et al. YEAR, Journal, Vol, Page
--   bibcode XXXX · DOI ... · arXiv ...
--   (instrument / method / table number the values came from)
--
-- Why: the reasoning, including why this table and not another, and any
-- NASA EA context (what the archive says, and how we differ).
--
-- Caveats: units, m sin i vs true mass, projected vs true separation,
-- disputed values and which solution we took.
```

- Every bibcode must be one the user confirmed or that came from ADS. Never
  write one from memory.
- Cite the primary source, not a review or catalog that quotes it.
- No em dashes anywhere in the file (a hook flags them).

## 4. SQL

- Idempotent: `CREATE TABLE IF NOT EXISTS`, `INSERT ... ON CONFLICT ... DO
  UPDATE` (or `DO NOTHING`), guarded `UPDATE`s with a `WHERE` that pins exact
  rows. Running it twice must be harmless.
- Wrap in `BEGIN; ... COMMIT;` if the file has more than one statement that
  must land together.
- New tables live only in migrations. `etl/schema.sql` is the base schema
  for CI; do not edit it for a migration.

## 5. Citation chain check (the "cite every surfaced datum" rule)

For each value this migration adds or changes, answer in your handoff:

1. Does it reach the UI? Trace: table → query in `api/index.py` →
   response model in `api/models.py` → type in `web/src/api.ts` → component
   (usually `web/src/pages/PlanetDetail.tsx`).
2. If it reaches the UI, is its citation (bibcode, label, link) carried along
   the same path and shown next to it?
3. If not, say so plainly. Either include the API and UI changes in this work
   (as the satellites change did) or list it as citation debt for the user to
   decide on. A bibcode that only lives in a SQL comment does not count.

## 6. Hand over

Give the user:

- The file path.
- A summary: rows touched per table, and anything you chose between
  (conflicting values, which solution, NULLs left on purpose).
- A verification block they can run, which changes nothing:

```sql
BEGIN;
\i etl/migrations/NNN_slug.sql
-- checks: SELECT the rows this migration should have written
SELECT ... ;
ROLLBACK;
```

(If the file has its own BEGIN/COMMIT, give the checks as a separate SELECT
to run after applying instead.)

- The citation chain result from step 5.

Do not tell the user to apply it, and do not prompt them to commit. They
decide when.

## 7. After the user applies it

If the migration came from a literature deep dive, update the dated log in
`docs/citation_enrichment_playbook.md` (local, gitignored, never commit it)
and the deep-dive ledger memory. See the `deep-dive` skill.
