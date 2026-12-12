"""Keep the archive-promoted rows of planet_derived_measurements current.

Migrations 086, 087 and 127 copied five parameters from the NASA Exoplanet
Archive's default parameter set (planets_current.raw_row) into
planet_derived_measurements once, with provenance 'nasa_exoplanet_archive' and
the per-parameter reflink as the citation:

    projected_obliquity      pl_projobliq   (086)
    true_obliquity           pl_trueobliq   (086)
    stellar_rotation_period  st_rotp        (087)
    stellar_vsini            st_vsin        (087)
    orbital_inclination      pl_orbincl     (127)

A one-time copy goes stale as the archive changes its default solutions. A
2026-12-12 audit found about 280 of ~5,500 rows out of date (eps Ind A's
stellar rotation period among them), so this step re-derives those rows from
the newest snapshot every night, right after the load.

What it does, in one transaction:
  * deletes every 'nasa_exoplanet_archive' row for the five quantities;
  * re-inserts them from planets_current with the rules of 086/087/127
    (lim = 0 only, ADS bibcode from the reflink, unc_lo = |err2|, skip any
    planet that has a 'curated' row for the quantity);
  * decodes '%26' to '&' in the bibcode. The reflink hrefs are URL-encoded,
    so the original copies stored A&A bibcodes as 'A%26A', which the web
    app's encodeURIComponent then double-encodes into broken ADS links.

Curated rows are never touched. Nothing references these rows by key, so
delete-and-reinsert is safe. The same SQL was applied once by migration
130_refresh_archive_promotes.sql; that file is the frozen record, this module
is the live version.

Every run prints what changed (added, removed, value or citation changed) so
the nightly log shows each archive revision.

Run:
    python -m etl.refresh_archive_promotes [--dry-run]

--dry-run does the whole refresh inside a transaction, prints the change
report, and rolls back.
"""

from __future__ import annotations

import argparse
import os
import sys

import psycopg
from dotenv import load_dotenv
from psycopg.rows import dict_row

# (quantity, raw_row field, unit, curator_note). Notes match 086/087/127.
PROMOTED: list[tuple[str, str, str, str]] = [
    (
        "projected_obliquity",
        "pl_projobliq",
        "deg",
        "NASA Exoplanet Archive default parameter set (pl_projobliq); sky-projected spin-orbit angle.",
    ),
    (
        "true_obliquity",
        "pl_trueobliq",
        "deg",
        "NASA Exoplanet Archive default parameter set (pl_trueobliq); de-projected 3-D spin-orbit angle.",
    ),
    (
        "stellar_rotation_period",
        "st_rotp",
        "days",
        "NASA Exoplanet Archive default parameter set (st_rotp); host-star rotation period.",
    ),
    (
        "stellar_vsini",
        "st_vsin",
        "km_s",
        "NASA Exoplanet Archive default parameter set (st_vsin); host-star projected rotation velocity.",
    ),
    (
        "orbital_inclination",
        "pl_orbincl",
        "deg",
        "NASA Exoplanet Archive default parameter set (pl_orbincl); orbital inclination to the line of sight.",
    ),
]

QUANTITIES = [q for q, _, _, _ in PROMOTED]

# Statements take query parameters, so a literal '%' is written '%%'.
SNAPSHOT_SQL = """
CREATE TEMP TABLE _promote_before ON COMMIT DROP AS
SELECT pl_name, quantity, value, bibcode
FROM planet_derived_measurements
WHERE provenance = 'nasa_exoplanet_archive'
  AND quantity = ANY(%(quantities)s);
"""

DELETE_SQL = """
DELETE FROM planet_derived_measurements
WHERE provenance = 'nasa_exoplanet_archive'
  AND quantity = ANY(%(quantities)s);
"""

INSERT_SQL = """
INSERT INTO planet_derived_measurements
    (pl_name, quantity, value, unc_hi, unc_lo, unit, model, bibcode, curator_note, provenance)
SELECT p.pl_name, s.quantity, v.value, v.err1, abs(v.err2), s.unit, NULL, v.bibcode, s.note,
       'nasa_exoplanet_archive'
FROM unnest(%(quantities)s::text[], %(fields)s::text[], %(units)s::text[], %(notes)s::text[])
     AS s(quantity, field, unit, note)
CROSS JOIN planets_current p
CROSS JOIN LATERAL (
    SELECT NULLIF(p.raw_row->>s.field, '')::double precision                         AS value,
           NULLIF(p.raw_row->>(s.field || 'err1'), '')::double precision             AS err1,
           NULLIF(p.raw_row->>(s.field || 'err2'), '')::double precision             AS err2,
           COALESCE(NULLIF(p.raw_row->>(s.field || 'lim'), '')::double precision, 0) AS lim,
           replace(substring(p.raw_row->>(s.field || '_reflink') from 'abs/([^/]+)/abstract'),
                   '%%26', '&')                                                      AS bibcode
) v
WHERE v.value IS NOT NULL
  AND v.lim = 0
  AND v.bibcode IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM planet_derived_measurements c
      WHERE c.provenance = 'curated'
        AND c.pl_name = p.pl_name
        AND c.quantity = s.quantity
  )
ON CONFLICT (pl_name, quantity, bibcode) DO NOTHING;
"""

# One row per (planet, quantity) that differs between before and after.
# Bibcodes are compared with '%26' decoded, so the one-time A&A fix is
# reported as a citation fix, not a new paper.
CHANGES_SQL = """
WITH after AS (
    SELECT pl_name, quantity, value, bibcode
    FROM planet_derived_measurements
    WHERE provenance = 'nasa_exoplanet_archive'
      AND quantity = ANY(%(quantities)s)
)
SELECT COALESCE(a.quantity, b.quantity) AS quantity,
       COALESCE(a.pl_name, b.pl_name)   AS pl_name,
       b.value AS old_value, a.value AS new_value,
       b.bibcode AS old_bibcode, a.bibcode AS new_bibcode,
       CASE
         WHEN b.pl_name IS NULL THEN 'added'
         WHEN a.pl_name IS NULL THEN 'removed'
         WHEN replace(b.bibcode, '%%26', '&') IS DISTINCT FROM a.bibcode THEN 'new reference'
         WHEN b.value IS DISTINCT FROM a.value THEN 'value changed'
         ELSE 'bibcode decoded'
       END AS change
FROM after a
FULL JOIN _promote_before b ON b.pl_name = a.pl_name AND b.quantity = a.quantity
WHERE b.pl_name IS NULL
   OR a.pl_name IS NULL
   OR b.bibcode IS DISTINCT FROM a.bibcode
   OR b.value IS DISTINCT FROM a.value
ORDER BY change, quantity, pl_name;
"""


def _params() -> dict[str, list[str]]:
    return {
        "quantities": QUANTITIES,
        "fields": [f for _, f, _, _ in PROMOTED],
        "units": [u for _, _, u, _ in PROMOTED],
        "notes": [n for _, _, _, n in PROMOTED],
    }


def refresh(conn: psycopg.Connection) -> list[dict]:
    """Run the refresh on an open transaction. Returns the change rows.

    The caller decides whether to commit or roll back.
    """
    params = _params()
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(SNAPSHOT_SQL, params)
        cur.execute(DELETE_SQL, params)
        cur.execute(INSERT_SQL, params)
        cur.execute(CHANGES_SQL, params)
        return cur.fetchall()


def report(changes: list[dict], limit: int = 200) -> None:
    counts: dict[tuple[str, str], int] = {}
    for c in changes:
        key = (c["change"], c["quantity"])
        counts[key] = counts.get(key, 0) + 1
    if not changes:
        print("Archive-promoted rows already match the current snapshot; no changes.")
        return
    print("Changes by kind and quantity:")
    for (change, quantity), n in sorted(counts.items()):
        print(f"  {change:16} {quantity:24} {n}")
    print()
    for c in changes[:limit]:
        print(
            f"  {c['change']:16} {c['quantity']:24} {c['pl_name']:28} "
            f"{c['old_value']!s:>10} -> {c['new_value']!s:<10} "
            f"{c['old_bibcode'] or '-'} -> {c['new_bibcode'] or '-'}"
        )
    if len(changes) > limit:
        print(f"  ... and {len(changes) - limit} more")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="run the refresh in a transaction, print the changes, then roll back",
    )
    args = parser.parse_args(argv)

    load_dotenv()
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        changes = refresh(conn)
        report(changes)
        if args.dry_run:
            conn.rollback()
            print("\nDry run: rolled back, nothing written.")
        else:
            conn.commit()
            print(f"\nCommitted {len(changes)} change(s).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
