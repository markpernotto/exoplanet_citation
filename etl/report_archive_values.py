"""Nightly read-only report on the archive values the site serves.

Since migration 132 the site reads NASA Exoplanet Archive values straight
from the latest snapshot through the archive_values view, so nothing is
copied and nothing needs refreshing (finding F1 in
docs/data_quality_checks.md). This module only reports, for the nightly log:

  1. what the archive revised since the previous snapshot, for the fields the
     site serves (added, removed, new reference, value changed);
  2. reviews that no longer apply because the archive changed the reviewed
     value or its reference (archive_value_reviews; the value now shows as
     unreviewed until someone looks again);
  3. planets not on the reclassification list whose pl_eqt fails the
     starlight test (finding F2), for human review. Nothing is reclassified
     automatically; candidates join the list by migration.

It never writes. It replaces etl/refresh_archive_promotes.py, which rewrote
the copies every night.

Run:
    python -m etl.report_archive_values
"""

from __future__ import annotations

import os
import sys

import psycopg
from dotenv import load_dotenv
from psycopg.rows import dict_row

# Both snapshots through the same view, so the rules (lim = 0, bibcode
# required and '%26'-decoded, pl_eqt only when reclassified) are identical.
REVISIONS_SQL = """
WITH dates AS (
    SELECT max(snapshot_date) AS cur,
           (SELECT max(snapshot_date) FROM planets_snapshots
            WHERE snapshot_date < (SELECT max(snapshot_date) FROM planets_snapshots)) AS prev
    FROM planets_snapshots
), cur AS (
    SELECT a.* FROM archive_values_by_snapshot a, dates WHERE a.snapshot_date = dates.cur
), prev AS (
    SELECT a.* FROM archive_values_by_snapshot a, dates WHERE a.snapshot_date = dates.prev
)
SELECT COALESCE(c.quantity, p.quantity) AS quantity,
       COALESCE(c.pl_name, p.pl_name)   AS pl_name,
       p.value AS old_value, c.value AS new_value,
       p.bibcode AS old_bibcode, c.bibcode AS new_bibcode,
       CASE
         WHEN p.pl_name IS NULL THEN 'added'
         WHEN c.pl_name IS NULL THEN 'removed'
         WHEN p.bibcode IS DISTINCT FROM c.bibcode THEN 'new reference'
         ELSE 'value changed'
       END AS change
FROM cur c
FULL JOIN prev p ON p.pl_name = c.pl_name AND p.archive_field = c.archive_field
WHERE p.pl_name IS NULL
   OR c.pl_name IS NULL
   OR p.bibcode IS DISTINCT FROM c.bibcode
   OR p.value IS DISTINCT FROM c.value
ORDER BY change, quantity, pl_name;
"""

# Reviews whose archive value or reference has moved on.
STALE_REVIEWS_SQL = """
SELECT rv.pl_name, rv.archive_field, rv.verdict,
       rv.archive_value, a.value AS current_value,
       rv.archive_bibcode, a.bibcode AS current_bibcode
FROM archive_value_reviews rv
LEFT JOIN archive_values a
       ON a.pl_name = rv.pl_name AND a.archive_field = rv.archive_field
WHERE a.pl_name IS NULL
   OR a.value IS DISTINCT FROM rv.archive_value
   OR a.bibcode IS DISTINCT FROM rv.archive_bibcode
ORDER BY rv.pl_name, rv.archive_field;
"""

# Planets NOT on the reclassification list whose pl_eqt fails the starlight
# test (more than 3x the hottest temperature starlight can give at
# periastron, zero albedo, full redistribution), plus imaged planets the test
# cannot check. The semi-major axis falls back to Kepler's third law and the
# stellar radius/temperature to luminosity, for the test only.
CANDIDATES_SQL = """
WITH base AS (
    SELECT pl_name,
           raw_row->>'discoverymethod'                                 AS method,
           NULLIF(raw_row->>'pl_eqt', '')::double precision            AS eqt,
           NULLIF(raw_row->>'st_teff', '')::double precision           AS teff,
           NULLIF(raw_row->>'st_rad', '')::double precision            AS rstar,
           NULLIF(raw_row->>'st_lum', '')::double precision            AS log_lum,
           COALESCE(NULLIF(raw_row->>'pl_orbsmax', '')::double precision,
                    power(power(NULLIF(raw_row->>'pl_orbper', '')::double precision / 365.25, 2)
                          * NULLIF(raw_row->>'st_mass', '')::double precision, 1.0 / 3))
                                                                       AS a_au,
           COALESCE(NULLIF(raw_row->>'pl_orbeccen', '')::double precision, 0) AS ecc,
           replace(substring(raw_row->>'pl_eqt_reflink' from 'abs/([^/]+)/abstract'),
                   '%26', '&')                                         AS bibcode
    FROM planets_current p
    WHERE NULLIF(raw_row->>'pl_eqt', '') IS NOT NULL
      AND NOT EXISTS (
          SELECT 1 FROM archive_field_reclassifications r
          WHERE r.pl_name = p.pl_name AND r.archive_field = 'pl_eqt')
), tested AS (
    SELECT *,
           COALESCE(teff * sqrt(rstar * 0.00465047 / (2 * a_au * (1 - ecc))),
                    278.6 * power(10, log_lum / 4) / sqrt(a_au * (1 - ecc))) AS starlight_max
    FROM base
    WHERE (a_au > 0 AND ecc < 1)
       OR (a_au IS NULL AND method = 'Imaging')
)
SELECT pl_name, method, eqt, round(starlight_max::numeric, 1) AS starlight_max,
       round((eqt / starlight_max)::numeric, 1) AS ratio, bibcode
FROM tested
WHERE eqt > 3 * starlight_max
   OR (starlight_max IS NULL AND method = 'Imaging')
ORDER BY ratio DESC NULLS FIRST, pl_name;
"""


def collect(conn: psycopg.Connection) -> tuple[list[dict], list[dict], list[dict]]:
    """Return (revisions, stale reviews, reclassification candidates)."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(REVISIONS_SQL)
        revisions = cur.fetchall()
        cur.execute(STALE_REVIEWS_SQL)
        stale = cur.fetchall()
        cur.execute(CANDIDATES_SQL)
        candidates = cur.fetchall()
    return revisions, stale, candidates


def report_revisions(revisions: list[dict], limit: int = 200) -> None:
    if not revisions:
        print("No archive revisions to served fields since the previous snapshot.")
        return
    counts: dict[tuple[str, str], int] = {}
    for r in revisions:
        key = (r["change"], r["quantity"])
        counts[key] = counts.get(key, 0) + 1
    print("Archive revisions since the previous snapshot, by kind and quantity:")
    for (change, quantity), n in sorted(counts.items()):
        print(f"  {change:16} {quantity:24} {n}")
    print()
    for r in revisions[:limit]:
        print(
            f"  {r['change']:16} {r['quantity']:24} {r['pl_name']:28} "
            f"{r['old_value']!s:>10} -> {r['new_value']!s:<10} "
            f"{r['old_bibcode'] or '-'} -> {r['new_bibcode'] or '-'}"
        )
    if len(revisions) > limit:
        print(f"  ... and {len(revisions) - limit} more")


def report_stale(stale: list[dict]) -> None:
    if not stale:
        print("Every review still matches the archive.")
        return
    print(f"Reviews the archive has since changed ({len(stale)}; now shown as unreviewed):")
    for s in stale:
        print(
            f"  {s['pl_name']:32} {s['archive_field']:14} {s['verdict']:12} "
            f"{s['archive_value']!s:>10} -> {s['current_value']!s:<10} "
            f"{s['archive_bibcode']} -> {s['current_bibcode'] or '-'}"
        )


def report_candidates(candidates: list[dict]) -> None:
    if not candidates:
        print("No new pl_eqt reclassification candidates.")
        return
    print(f"pl_eqt reclassification candidates for review ({len(candidates)}; nothing written):")
    for c in candidates:
        print(
            f"  {c['pl_name']:32} {c['method'] or '-':16} eqt {c['eqt']!s:>8} K  "
            f"starlight max {c['starlight_max']!s:>8}  ratio {c['ratio']!s:>7}  {c['bibcode'] or '-'}"
        )


def main() -> int:
    load_dotenv()
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        conn.read_only = True
        revisions, stale, candidates = collect(conn)
    report_revisions(revisions)
    print()
    report_stale(stale)
    print()
    report_candidates(candidates)
    return 0


if __name__ == "__main__":
    sys.exit(main())
