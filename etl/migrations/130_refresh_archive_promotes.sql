-- 130_refresh_archive_promotes.sql
-- Re-derive the archive-promoted rows of planet_derived_measurements from the
-- current NASA Exoplanet Archive snapshot, and fix their A&A bibcodes.
--
-- Data-quality check #1 (docs/data_quality_checks.md), audited 2026-12-12.
-- Migrations 086 (obliquity), 087 (stellar spin) and 127 (orbital
-- inclination) copied five archive parameters once, with provenance
-- 'nasa_exoplanet_archive' and the per-parameter reflink as the citation.
-- The archive has revised its default solutions since. Against the
-- 2026-12-12 snapshot, of ~5,500 copied rows:
--   104  archive switched to a different paper (about 40 of them the same
--        paper moving from arXiv preprint to journal bibcode)
--   174  new in the archive, never copied
--     3  archive now gives an upper limit (TOI-2134 b and c, WASP-156 b v sin i)
--     4  planet no longer in the archive (CD-35 2722 b, renamed CD-35 2722 B b
--        by the archive and handled in 128 for other tables; WASP-18 c,
--        WASP-126 c, TOI-1272 c)
--     1  same paper, revised value (TOI-6130 b v sin i 8.4 -> 5.3)
-- The case that opened the check: eps Ind A b stellar_rotation_period held
-- -35.732 d (Feng et al. 2019, 2019MNRAS.490.5002F); the archive default is
-- now 18.33 d (Sanghi et al. 2026, 2026AJ....172..115S).
--
-- Bibcode fix: the reflink hrefs are URL-encoded, so the original copies
-- stored A&A bibcodes as 'A%26A' (e.g. 2013A%26A...549A..48T). The web app
-- builds ADS links with encodeURIComponent, which turned those into
-- 'A%2526A' and broken links. Count before this migration: 137 rows (89
-- stellar_vsini, 40 orbital_inclination, 5 projected_obliquity,
-- 2 stellar_rotation_period, 1 true_obliquity). The API already decodes this for discovery
-- references (api/index.py, _BIBCODE_SQL); these rows now store '&'.
--
-- Rules (unchanged from 086/087/127):
--   * lim = 0 only; bibcode from the reflink (rows without an ADS abstract
--     link are skipped, bibcode is part of the PK);
--   * unc_hi = err1, unc_lo = abs(err2); model NULL;
--   * never touch, or add beside, a planet's 'curated' row for the quantity.
--
-- Why delete-and-reinsert: these rows claim to mirror the archive default,
-- so the archive's current snapshot is the whole truth for them. Nothing
-- references planet_derived_measurements by key. Curated rows are untouched.
--
-- From now on the same refresh runs nightly after the load
-- (etl/refresh_archive_promotes.py, .github/workflows/nightly.yml). This file
-- is the frozen one-time record; the module is the live version.
--
-- Idempotent: re-running re-derives the same rows from the same snapshot.

BEGIN;

DELETE FROM planet_derived_measurements
WHERE provenance = 'nasa_exoplanet_archive'
  AND quantity IN ('projected_obliquity', 'true_obliquity', 'stellar_rotation_period',
                   'stellar_vsini', 'orbital_inclination');

INSERT INTO planet_derived_measurements
    (pl_name, quantity, value, unc_hi, unc_lo, unit, model, bibcode, curator_note, provenance)
SELECT p.pl_name, s.quantity, v.value, v.err1, abs(v.err2), s.unit, NULL, v.bibcode, s.note,
       'nasa_exoplanet_archive'
FROM (VALUES
    ('projected_obliquity',     'pl_projobliq', 'deg',
     'NASA Exoplanet Archive default parameter set (pl_projobliq); sky-projected spin-orbit angle.'),
    ('true_obliquity',          'pl_trueobliq', 'deg',
     'NASA Exoplanet Archive default parameter set (pl_trueobliq); de-projected 3-D spin-orbit angle.'),
    ('stellar_rotation_period', 'st_rotp',      'days',
     'NASA Exoplanet Archive default parameter set (st_rotp); host-star rotation period.'),
    ('stellar_vsini',           'st_vsin',      'km_s',
     'NASA Exoplanet Archive default parameter set (st_vsin); host-star projected rotation velocity.'),
    ('orbital_inclination',     'pl_orbincl',   'deg',
     'NASA Exoplanet Archive default parameter set (pl_orbincl); orbital inclination to the line of sight.')
) AS s(quantity, field, unit, note)
CROSS JOIN planets_current p
CROSS JOIN LATERAL (
    SELECT NULLIF(p.raw_row->>s.field, '')::double precision                         AS value,
           NULLIF(p.raw_row->>(s.field || 'err1'), '')::double precision             AS err1,
           NULLIF(p.raw_row->>(s.field || 'err2'), '')::double precision             AS err2,
           COALESCE(NULLIF(p.raw_row->>(s.field || 'lim'), '')::double precision, 0) AS lim,
           replace(substring(p.raw_row->>(s.field || '_reflink') from 'abs/([^/]+)/abstract'),
                   '%26', '&')                                                       AS bibcode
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

COMMIT;

-- Verify (after applying):
--   -- eps Ind A b: expect 18.33, 2026AJ....172..115S
--   SELECT value, bibcode FROM planet_derived_measurements
--    WHERE pl_name = 'eps Ind A b' AND quantity = 'stellar_rotation_period';
--   -- no URL-encoded bibcodes left in these rows: expect 0
--   SELECT count(*) FROM planet_derived_measurements
--    WHERE provenance = 'nasa_exoplanet_archive' AND bibcode LIKE '%\%26%';
--   -- rows per quantity (audit: match + switched + new + revised): expect about
--   -- 2,332 inclination, 2,007 v sin i, 911 rotation, 240 projected and
--   -- 67 true obliquity
--   SELECT quantity, count(*) FROM planet_derived_measurements
--    WHERE provenance = 'nasa_exoplanet_archive' GROUP BY quantity ORDER BY quantity;
