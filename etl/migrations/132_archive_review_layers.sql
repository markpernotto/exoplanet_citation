-- 132_archive_review_layers.sql
-- Separate what the archive says, what we concluded about it, and what we
-- harvested ourselves; one view decides what the site shows and says why.
--
-- Data-quality checks #1 and #5, findings F1 to F3
-- (docs/data_quality_checks.md), designed 2026-12-14.
--
-- Why: migrations 086, 087 and 127 copied five NASA Exoplanet Archive
-- parameters into planet_derived_measurements, the table that also holds our
-- curated values, and 131 copied a sixth (pl_eqt as effective_temperature).
-- Every judgment about an archive value then had to survive the nightly copy
-- (130's delete and re-insert), and which row wins was decided again in the
-- browser. The F3 audit (archive values that are midpoints of a published
-- range, or were never measured) would have needed yet another exception.
-- Instead, three layers, each owned by one party and never written by
-- another:
--
--   archive_values (view)          what the archive says, from the latest
--                                  snapshot; always current, so F1 cannot
--                                  recur and nothing needs refreshing
--   archive_value_reviews (table)  our verdict on one archive value: verdict,
--                                  method, quoted evidence. Applies only
--                                  while the archive's value and bibcode
--                                  still match what was reviewed
--   planet_derived_measurements    curated values only, now able to hold a
--                                  published range (value_min, value_max)
--
--   planet_measurements_resolved (view)  every row from both sources with a
--                                  status, and shown = true on the one row
--                                  per planet and quantity the site displays
--
-- archive_field_reclassifications (131) stays: it records what a field means
-- for a planet, independent of the value. archive_values reads it.
--
-- Rules carried over unchanged from 086/087/127/130/131: lim = 0 only; the
-- bibcode comes from the per-parameter reflink with '%26' decoded to '&';
-- rows without a bibcode are not served (nothing uncited is shown); unc_hi =
-- err1, unc_lo = |err2|. Curated beats archive; within a source, the bibcode
-- that sorts last (byte order, as the web app compared it) wins.
--
-- Status values in planet_measurements_resolved:
--   curated             hand-entered from a reviewed paper
--   archive_unreviewed  archive value, not reviewed (or the archive changed it
--                       since the review)
--   archive_checked     reviewed: the cited paper derives this value
--   archive_quoted      reviewed: the cited paper quotes it from another
--                       (secondary, compilation, mixed); primary_bibcode
--                       names the source when known
--   archive_unresolved  reviewed, but the paper's text could not settle it
--   archive_withheld    reviewed: the value is not in the paper (e.g. a
--                       range's midpoint) or was never measured; returned
--                       with the reason, never shown
--
-- Removed: the 'nasa_exoplanet_archive' rows of planet_derived_measurements.
-- They are copies of raw_row values in planets_snapshots, which keeps every
-- snapshot, so nothing is lost. The view now produces them.
--
-- Deploy order: apply this, then deploy the code (api/index.py reads the
-- resolved view; etl/refresh_archive_promotes.py, which rewrote the copies
-- nightly, is replaced by the read-only etl/report_archive_values.py).
-- Idempotent. No BEGIN/COMMIT inside, so it can be dry-run in a transaction.

-- 1. Curated rows can hold a published range ---------------------------------

ALTER TABLE planet_derived_measurements
    ADD COLUMN IF NOT EXISTS value_min DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS value_max DOUBLE PRECISION;

COMMENT ON COLUMN planet_derived_measurements.value_min IS
  'Lower end of a range the paper publishes instead of a single value (value is then NULL). Set together with value_max.';
COMMENT ON COLUMN planet_derived_measurements.value_max IS
  'Upper end of a published range. See value_min.';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'derived_range_pair_ck'
                     AND conrelid = 'planet_derived_measurements'::regclass) THEN
        ALTER TABLE planet_derived_measurements
            ADD CONSTRAINT derived_range_pair_ck
            CHECK ((value_min IS NULL) = (value_max IS NULL)
                   AND (value_min IS NULL OR value_min <= value_max));
    END IF;
END $$;

-- 2. Our verdicts on archive values -----------------------------------------

CREATE TABLE IF NOT EXISTS archive_value_reviews (
    pl_name          text             NOT NULL,
    archive_field    text             NOT NULL,
    archive_bibcode  text             NOT NULL,
    archive_value    double precision NOT NULL,
    verdict          text             NOT NULL CHECK (verdict IN (
                         'primary', 'secondary', 'compilation', 'mixed',
                         'not_in_text', 'not_measured', 'unresolved')),
    method           text,
    primary_bibcode  text,
    evidence         text             NOT NULL,
    note             text,
    reviewed_on      date             NOT NULL,
    PRIMARY KEY (pl_name, archive_field, archive_bibcode, archive_value)
);

COMMENT ON TABLE archive_value_reviews IS
  'Our verdict on one NASA Exoplanet Archive value, checked against the text of its cited paper. A review applies only while the archive''s current value and bibcode equal archive_value and archive_bibcode; otherwise the value counts as unreviewed and the row stays as history. Added only by migration.';
COMMENT ON COLUMN archive_value_reviews.verdict IS
  'primary: the paper derives the value. secondary / compilation / mixed: it quotes it (primary_bibcode names the source when known). not_in_text: the paper does not give this number (e.g. the archive stored a range''s midpoint). not_measured: an assumed input, not a measurement. unresolved: the text could not settle it.';
COMMENT ON COLUMN archive_value_reviews.method IS
  'How the paper obtained the value, in a short consistent phrase (e.g. "spectral fit, BT-Settl"). Served as the row''s model.';
COMMENT ON COLUMN archive_value_reviews.evidence IS
  'Where the verdict rests: section or table, and a short quote.';

-- 3. What the archive says ----------------------------------------------------
-- One row per snapshot, planet and promoted field. pl_eqt is served only for
-- planets on the reclassification list, under the quantity the list names
-- (effective_temperature). archive_values is the latest snapshot; the
-- per-snapshot view lets the nightly report compare two snapshots with the
-- same rules (etl/report_archive_values.py).

CREATE OR REPLACE VIEW archive_values_by_snapshot AS
SELECT p.snapshot_date,
       p.pl_name,
       f.archive_field,
       COALESCE(r.reclassified_as, f.quantity) AS quantity,
       v.value,
       v.err1                                  AS unc_hi,
       abs(v.err2)                             AS unc_lo,
       f.unit,
       v.bibcode,
       CASE WHEN r.pl_name IS NOT NULL THEN
           'NASA Exoplanet Archive default parameter set (' || f.archive_field || '). '
           || 'The archive files this self-luminous planet''s fitted effective '
           || 'temperature under equilibrium temperature; reclassified after review '
           || '(archive_field_reclassifications).'
       ELSE f.note END                         AS curator_note
FROM (VALUES
    ('pl_projobliq', 'projected_obliquity',     'deg',  false,
     'NASA Exoplanet Archive default parameter set (pl_projobliq); sky-projected spin-orbit angle.'),
    ('pl_trueobliq', 'true_obliquity',          'deg',  false,
     'NASA Exoplanet Archive default parameter set (pl_trueobliq); de-projected 3-D spin-orbit angle.'),
    ('st_rotp',      'stellar_rotation_period', 'days', false,
     'NASA Exoplanet Archive default parameter set (st_rotp); host-star rotation period.'),
    ('st_vsin',      'stellar_vsini',           'km_s', false,
     'NASA Exoplanet Archive default parameter set (st_vsin); host-star projected rotation velocity.'),
    ('pl_orbincl',   'orbital_inclination',     'deg',  false,
     'NASA Exoplanet Archive default parameter set (pl_orbincl); orbital inclination to the line of sight.'),
    ('pl_eqt',       'equilibrium_temperature', 'K',    true,  NULL)
) AS f(archive_field, quantity, unit, only_if_reclassified, note)
CROSS JOIN planets_snapshots p
LEFT JOIN archive_field_reclassifications r
       ON r.pl_name = p.pl_name AND r.archive_field = f.archive_field
CROSS JOIN LATERAL (
    SELECT NULLIF(p.raw_row->>f.archive_field, '')::double precision                         AS value,
           NULLIF(p.raw_row->>(f.archive_field || 'err1'), '')::double precision             AS err1,
           NULLIF(p.raw_row->>(f.archive_field || 'err2'), '')::double precision             AS err2,
           COALESCE(NULLIF(p.raw_row->>(f.archive_field || 'lim'), '')::double precision, 0) AS lim,
           replace(substring(p.raw_row->>(f.archive_field || '_reflink') from 'abs/([^/]+)/abstract'),
                   '%26', '&')                                                               AS bibcode
) v
WHERE (NOT f.only_if_reclassified OR r.pl_name IS NOT NULL)
  AND v.value IS NOT NULL
  AND v.lim = 0
  AND v.bibcode IS NOT NULL;

CREATE OR REPLACE VIEW archive_values AS
SELECT pl_name, archive_field, quantity, value, unc_hi, unc_lo, unit, bibcode, curator_note
FROM archive_values_by_snapshot
WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots);

COMMENT ON VIEW archive_values_by_snapshot IS
  'archive_values for every snapshot in planets_snapshots, for comparing snapshots. The reclassification list is applied as it stands today.';
COMMENT ON VIEW archive_values IS
  'NASA Exoplanet Archive values the site serves as measurements, read from the latest snapshot (planets_current.raw_row). Never copied; see archive_value_reviews for our verdicts and planet_measurements_resolved for what is shown.';

-- 4. What the site shows ------------------------------------------------------

CREATE OR REPLACE VIEW planet_measurements_resolved AS
WITH src AS (
    SELECT d.pl_name, d.quantity, d.value, d.unc_hi, d.unc_lo,
           d.value_min, d.value_max, d.unit, d.model, d.bibcode,
           d.curator_note, d.provenance,
           'curated'::text           AS status,
           NULL::text                AS archive_field,
           NULL::text                AS verdict,
           NULL::text                AS primary_bibcode,
           NULL::text                AS review_evidence,
           NULL::text                AS review_note,
           NULL::date                AS reviewed_on,
           0                         AS source_rank
    FROM planet_derived_measurements d
    -- Only curated rows live here now; this also ignores any copy written by
    -- the retired refresh if it runs between applying this and deploying.
    WHERE d.provenance = 'curated'
    UNION ALL
    SELECT a.pl_name, a.quantity, a.value, a.unc_hi, a.unc_lo,
           NULL, NULL, a.unit, rv.method, a.bibcode,
           a.curator_note, 'nasa_exoplanet_archive',
           CASE
             WHEN rv.verdict IS NULL                                 THEN 'archive_unreviewed'
             WHEN rv.verdict = 'primary'                             THEN 'archive_checked'
             WHEN rv.verdict IN ('secondary', 'compilation', 'mixed') THEN 'archive_quoted'
             WHEN rv.verdict = 'unresolved'                          THEN 'archive_unresolved'
             ELSE 'archive_withheld'
           END,
           a.archive_field, rv.verdict, rv.primary_bibcode,
           rv.evidence, rv.note, rv.reviewed_on,
           1
    FROM archive_values a
    LEFT JOIN archive_value_reviews rv
           ON rv.pl_name = a.pl_name
          AND rv.archive_field = a.archive_field
          AND rv.archive_bibcode = a.bibcode
          AND rv.archive_value = a.value
), ranked AS (
    SELECT src.*,
           status <> 'archive_withheld'
             AND (value IS NOT NULL OR value_min IS NOT NULL) AS eligible
    FROM src
)
SELECT pl_name, quantity, value, unc_hi, unc_lo, value_min, value_max, unit,
       model, bibcode, curator_note, provenance, status, archive_field,
       verdict, primary_bibcode, review_evidence, review_note, reviewed_on,
       eligible AND row_number() OVER (
           PARTITION BY pl_name, quantity
           ORDER BY eligible DESC, source_rank,
                    COALESCE(bibcode, '') COLLATE "C" DESC
       ) = 1 AS shown
FROM ranked;

COMMENT ON VIEW planet_measurements_resolved IS
  'Every derived measurement for a planet, curated and archive, with a status and shown = true on the single row per planet and quantity that the site displays. Withheld archive values are returned with their reason and never shown.';

-- 5. Retire the copies ----------------------------------------------------------
-- Report (not fail) any copied row the view does not reproduce exactly: the
-- archive may have changed since the last nightly refresh, in which case the
-- view's value is the current one.

DO $$
DECLARE
    copies int;
    unmatched int;
    other_prov int;
BEGIN
    SELECT count(*) INTO other_prov
    FROM planet_derived_measurements
    WHERE provenance NOT IN ('curated', 'nasa_exoplanet_archive');
    IF other_prov > 0 THEN
        RAISE EXCEPTION '132: % rows with an unexpected provenance; review before removing copies', other_prov;
    END IF;

    SELECT count(*) INTO copies
    FROM planet_derived_measurements WHERE provenance = 'nasa_exoplanet_archive';
    SELECT count(*) INTO unmatched
    FROM planet_derived_measurements d
    WHERE d.provenance = 'nasa_exoplanet_archive'
      AND NOT EXISTS (
          SELECT 1 FROM archive_values a
          WHERE a.pl_name = d.pl_name AND a.quantity = d.quantity
            AND a.bibcode = d.bibcode AND a.value = d.value);
    RAISE NOTICE '132: removing % archive copies; % not reproduced exactly by archive_values (archive changed since the last refresh)',
        copies, unmatched;
END $$;

DELETE FROM planet_derived_measurements WHERE provenance = 'nasa_exoplanet_archive';

-- Verify (run inside the dry-run transaction, or after applying):
--   -- copies gone: expect 0
--   SELECT count(*) FROM planet_derived_measurements WHERE provenance <> 'curated';
--   -- archive layer by quantity: the copy counts from before, plus planets
--   -- that also have a curated value for the quantity (they were skipped by
--   -- the copy and now appear with shown = false); effective_temperature up
--   -- to 68 (59 copied plus the 9 with a curated value)
--   SELECT quantity, count(*) FROM archive_values GROUP BY quantity ORDER BY quantity;
--   -- exactly one shown row per planet and quantity: expect 0 rows
--   SELECT pl_name, quantity FROM planet_measurements_resolved
--   WHERE shown GROUP BY pl_name, quantity HAVING count(*) > 1;
