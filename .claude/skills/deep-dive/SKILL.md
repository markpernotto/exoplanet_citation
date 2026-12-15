---
name: deep-dive
description: Run a literature deep dive for the Exoplanet Citation Atlas, enriching one system or cohort with values from published papers, every value cited to its primary source. Use when the user asks to do a deep dive, enrich a system, harvest data from a paper, or work through a themed set of planets (e.g. debris disks, imaged giants, misaligned orbits).
---

# Literature deep dive

The Atlas audits and enriches the NASA Exoplanet Archive. The rule that makes
it credible: **if we show a value from a paper, we cite that paper, visibly.**

This is collaborative work, one system at a time. Surface each decision and
ask. Do not batch through a cohort on your own.

The full background is in `docs/citation_enrichment_playbook.md` (local and
gitignored: read it, update it, never commit it). Where it disagrees with this
skill, this skill wins: it reflects rules the user set after the playbook was
written.

## The loop, per system

### 1. Agree on the target
Confirm the system (or the next one in the cohort) and what we are after:
atmosphere, masses, geometry, disk, spin, and so on. Check the playbook's
"Reviewed-systems ledger" and the deep-dive ledger memory so we do not redo
a finished system.

### 2. Check what we already hold
Write SELECTs covering the target in every relevant table (for example
`binary_companions`, `planet_atmospheres`, `system_orbital_geometry`,
`planet_derived_measurements`, `planet_satellites`, the citation graph) and
ask the user to run them. You never query the database yourself. Wait for the
results. We refine what exists rather than duplicate it.

### 3. Identify the paper(s)
- Find the **primary** source for each value. If a catalog or review quotes a
  number, chase the paper it came from. Never offer "trust the secondary" as
  an option.
- Verify bibcodes against ADS (`etl/sources/ads.py`, read-only). Never write a
  bibcode from memory.
- Tell the user which paper, which table or section, and why it is the right
  source.

### 4. The user pastes the tables
Do not draft values from abstracts or scrape full text. Name the table or
section you need; the user pastes it. Then read it carefully:
- units (Earth vs Jupiter masses, au vs arcsec)
- m sin i vs true mass; projected vs true separation
- which of several model solutions the paper prefers
- uncertainties, and anything flagged as tentative

Show the user the values you plan to take, with their table and row, before
writing SQL.

### 5. Capture, then write once
- Some dives span many systems (the debris-disk dive did). Record captured
  values in the playbook's in-progress section as you go, and write **one
  complete migration** once the full set is verified.
- Measured data or a cited model only. No estimate stacked on an estimate.
  Leave gaps visibly unknown.
- Write the migration with the `new-migration` skill, which also covers the
  citation chain to the UI.
- Credit sources in the citation graph (role and contribution are separate
  axes: role such as `follow_up`, `prior_detection`, `characterization`;
  contribution is what data we took, such as `binary_masses`, `atmosphere`,
  `mutual_inclination`).

### 6. Hand over and log
- Hand over the migration and verification block as `new-migration`
  describes. The user applies it.
- After it is applied, update the dated table in the playbook's
  "Deep-dive log" (date, systems, migration numbers, what was added) and the
  deep-dive ledger memory. Keep both current every dive.
- If the dive exposed a pattern in how the archive stores data (seen across
  planets, not a one-off error), propose a numbered entry for the "Findings"
  section of `docs/data_quality_checks.md` (F1, F2, ...): evidence with
  counts and examples, plus a rule going forward. Extend an existing entry
  instead of duplicating it.

## Things to watch

- Values the UI shows without a citation are citation debt. If you notice
  any, tell the user; do not quietly leave them.
- Data that is interesting but has no home in the schema: note it and ask.
  Do not force it into the nearest table.
- User-facing text that compares a planet to something should compare it to
  Earth only. No em dashes.
