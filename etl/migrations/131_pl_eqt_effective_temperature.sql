-- 131_pl_eqt_effective_temperature.sql
-- Stop presenting self-luminous planets' effective temperatures as
-- equilibrium temperatures, and serve them under their real name, cited.
--
-- Data-quality check #5 and finding F2 (docs/data_quality_checks.md),
-- reviewed 2026-12-12 to 2026-12-14 against the 2026-12-12 snapshot.
-- The NASA Exoplanet Archive has no planet effective-temperature column. For
-- young, self-luminous planets (almost all directly imaged) it stores the
-- temperature fitted to the planet's own emission in pl_eqt, the equilibrium
-- (starlight heating) field. Example: 51 Eri b's 807 +/- 45 K is the
-- petitRADTRANS effective temperature of Brown-Sevilla et al. 2023, quoted by
-- the cited Elliott et al. 2024 (PASA 41, 43).
--
-- The test: pl_eqt against the hottest temperature starlight can give the
-- planet, zero albedo, full redistribution, at periastron:
--   T_star * sqrt(R_star / (2 a (1-e)))   or, from luminosity,
--   278.6 K * L^(1/4) / sqrt(a (1-e))
-- with a from Kepler's third law when the archive gives none (test only).
-- Review of every planet with a pl_eqt:
--   58 fail at 3.5x to ~1,000x (basis 'starlight_test'); every planet that
--      passes sits at 2.5x or below, so the 3x line is clean;
--   10 imaged planets lack the stellar data for the test; for each, the host
--      would need an implausible luminosity (basis 'required_luminosity',
--      reason gives the number and what the archive says the host is).
-- Not included:
--   ZTF J1230-2655 b fails at 4.4x, but its pl_eqt has no reference (likely
--      computed by the archive), so it cannot be served with a citation.
--      Open in check #5; the nightly log flags it until reviewed.
--   15 transit planets at 1.5-2.5x and HR 5183 b (e = 0.84): plausible or a
--      separate question, see check #5.
--
-- What this migration does:
--   1. creates archive_field_reclassifications, the reviewed list (a human
--      decision per planet; new candidates are only flagged by the nightly
--      refresh and join by migration after review);
--   2. records the 68 planets;
--   3. copies their pl_eqt into planet_derived_measurements as
--      effective_temperature, provenance 'nasa_exoplanet_archive', with the
--      pl_eqt reference as the citation (same rules as 086/087/127/130:
--      lim = 0, bibcode required and '%26'-decoded, curated rows win).
-- The API (api/index.py) reports pl_eqt as NULL for listed planets, and the
-- nightly etl/refresh_archive_promotes.py keeps step 3 current.
--
-- Apply BEFORE deploying the code that reads this table.
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS archive_field_reclassifications (
    pl_name          text NOT NULL,
    archive_field    text NOT NULL,
    reclassified_as  text NOT NULL,
    basis            text NOT NULL CHECK (basis IN ('starlight_test', 'required_luminosity')),
    test_ratio       double precision,
    reason           text NOT NULL,
    reviewed_on      date NOT NULL,
    PRIMARY KEY (pl_name, archive_field)
);

COMMENT ON TABLE archive_field_reclassifications IS
  'Reviewed list of NASA Exoplanet Archive values that hold a different quantity than their field name says (finding F2: pl_eqt holding self-luminous effective temperatures). One row per planet and field; added only by migration after human review.';
COMMENT ON COLUMN archive_field_reclassifications.test_ratio IS
  'pl_eqt divided by the hottest periastron starlight temperature, at review time. NULL when the archive lacks the stellar data (basis required_luminosity).';

INSERT INTO archive_field_reclassifications
    (pl_name, archive_field, reclassified_as, basis, test_ratio, reason, reviewed_on)
SELECT l.pl_name, 'pl_eqt', 'effective_temperature', l.basis,
       round((t.eqt / t.starlight_max)::numeric, 1)::double precision,
       r.reason, DATE '2026-12-14'
FROM (VALUES
    -- Starlight test (58)
    ('USco1556 b',                    'starlight_test', NULL),
    ('2MASS J21252752-8138278 b',     'starlight_test', NULL),
    ('2MASS J0249-0557 c',            'starlight_test', NULL),
    ('USco1621 b',                    'starlight_test', NULL),
    ('2MASS J03590986+2009361 b',     'starlight_test', NULL),
    ('Oph 11 b',                      'starlight_test', NULL),
    ('2MASS J11550485-7919108 b',     'starlight_test', NULL),
    ('CFHTWIR-Oph 98 b',              'starlight_test', NULL),
    ('COCONUTS-2 b',                  'starlight_test', NULL),
    ('LP 261-75 b',                   'starlight_test', NULL),
    ('DH Tau b',                      'starlight_test', NULL),
    ('GU Psc b',                      'starlight_test', NULL),
    ('2MASS J22501512+2325342 b',     'starlight_test', NULL),
    ('G 196-3 b',                     'starlight_test', NULL),
    ('BD+60 1417 b',                  'starlight_test', NULL),
    ('GSC 06214-00210 b',             'starlight_test', NULL),
    ('CT Cha b',                      'starlight_test', NULL),
    ('WISEP J121756.91+162640.2 A b', 'starlight_test', NULL),
    ('HD 284149 AB b',                'starlight_test', NULL),
    ('TYC 8998-760-1 b',              'starlight_test', NULL),
    ('1RXS J160929.1-210524 b',       'starlight_test', NULL),
    ('ROXs 42 B b',                   'starlight_test', NULL),
    ('2MASS J12073346-3932539 b',     'starlight_test', NULL),
    ('2M0437 b',                      'starlight_test', NULL),
    ('2MASS J01225093-2439505 b',     'starlight_test', NULL),
    ('HD 106906 b',                   'starlight_test', NULL),
    ('HIP 78530 b',                   'starlight_test', NULL),
    ('TYC 8998-760-1 c',              'starlight_test', NULL),
    ('HD 203030 b',                   'starlight_test', NULL),
    ('GQ Lup b',                      'starlight_test', NULL),
    ('WISPIT 2 c',                    'starlight_test', NULL),
    ('PDS 70 b',                      'starlight_test', NULL),
    ('PDS 70 c',                      'starlight_test', NULL),
    ('HIP 65426 b',                   'starlight_test', NULL),
    ('HR 8799 b',                     'starlight_test', NULL),
    ('HD 143811 AB b',                'starlight_test', NULL),
    ('RX J0534.0-0221 b',             'starlight_test', NULL),
    ('HR 8799 c',                     'starlight_test', NULL),
    ('kap And b',                     'starlight_test', NULL),
    ('HD 95086 b',                    'starlight_test', NULL),
    ('HR 2562 b',                     'starlight_test', NULL),
    ('HR 8799 d',                     'starlight_test', NULL),
    ('TWA 7 b',                       'starlight_test', NULL),
    ('HIP 21152 b',                   'starlight_test', NULL),
    ('HD 206893 b',                   'starlight_test', NULL),
    ('AF Lep b',                      'starlight_test', NULL),
    ('HD 135344 A b',                 'starlight_test', NULL),
    ('HR 8799 e',                     'starlight_test', NULL),
    ('bet Pic b',                     'starlight_test', NULL),
    ('MWC 758 c',                     'starlight_test', NULL),
    ('GJ 504 b',                      'starlight_test', NULL),
    ('bet Pic d',                     'starlight_test', NULL),
    ('HD 206893 c',                   'starlight_test', NULL),
    ('51 Eri b',                      'starlight_test', NULL),
    ('eps Ind A b',                   'starlight_test', NULL),
    ('bet Pic c',                     'starlight_test', NULL),
    ('FU Tau b',                      'starlight_test', NULL),
    ('VHS J125601.92-125723.9 b',     'starlight_test', NULL),
    -- Required luminosity (10): L = (pl_eqt / 278.6 K)^4 * a(1-e) in L_sun
    ('2MASS J11011926-7732383 b',     'required_luminosity',
     'No host parameters in the archive. Starlight would need a host of about 2.3 million L_sun to give 2,677 K at 266 AU.'),
    ('ITG 15 b',                      'required_luminosity',
     'No host parameters in the archive. Starlight would need a host of about 3.3 million L_sun to give 2,601 K at 435 AU.'),
    ('HIP 77900 b',                   'required_luminosity',
     'Starlight would need a host of about 22 million L_sun to give 2,507 K at 3,319 AU; the host is a 13,646 K star.'),
    ('HIP 79098 AB b',                'required_luminosity',
     'Starlight would need a host of about 2.1 million L_sun to give 2,450 K at 345 AU; the host is a B9 V binary of 3.75 M_sun.'),
    ('HIP 81208 C b',                 'required_luminosity',
     'Starlight would need a host of about 67,000 L_sun to give 2,050 K at 23 AU; the host is an M dwarf of 0.135 M_sun.'),
    ('V2376 Ori b',                   'required_luminosity',
     'Starlight would need a host of about 230,000 L_sun to give 2,100 K at 71 AU; the host is an M star of 0.45 M_sun.'),
    ('WD 0806-661 b',                 'required_luminosity',
     'Starlight would need a host of about 6,700 L_sun to give 357 K at 2,500 AU; the host is a DQ white dwarf.'),
    ('CFBDSIR J145829+101343 b',      'required_luminosity',
     'Starlight would need a host of about 8 L_sun to give 370 K at 2.6 AU; the host is a 580 K brown dwarf of 0.021 M_sun.'),
    ('CWISEP J193518.59-154620.3 b',  'required_luminosity',
     'Starlight would need a host of about 9.5 L_sun to give 390 K at 2.48 AU; the host is a Y dwarf of 0.024 M_sun.'),
    ('WISE J033605.05-014350.4 b',    'required_luminosity',
     'Starlight would need a host of about 1.8 L_sun to give 325 K at 0.97 AU; the host is a 415 K brown dwarf of 0.0131 M_sun.')
) AS l(pl_name, basis, reason_override)
CROSS JOIN LATERAL (
    SELECT COALESCE(l.reason_override,
                    'pl_eqt exceeds 3x the hottest temperature starlight can give at periastron '
                    '(zero albedo, full redistribution); it is the planet''s own effective temperature.')
           AS reason
) r(reason)
LEFT JOIN LATERAL (
    SELECT NULLIF(p.raw_row->>'pl_eqt', '')::double precision AS eqt,
           COALESCE(
             NULLIF(p.raw_row->>'st_teff', '')::double precision
               * sqrt(NULLIF(p.raw_row->>'st_rad', '')::double precision * 0.00465047
                      / (2 * a.a_au * (1 - a.ecc))),
             278.6 * power(10, NULLIF(p.raw_row->>'st_lum', '')::double precision / 4)
               / sqrt(a.a_au * (1 - a.ecc))) AS starlight_max
    FROM planets_current p
    CROSS JOIN LATERAL (
        SELECT COALESCE(NULLIF(p.raw_row->>'pl_orbsmax', '')::double precision,
                        power(power(NULLIF(p.raw_row->>'pl_orbper', '')::double precision / 365.25, 2)
                              * NULLIF(p.raw_row->>'st_mass', '')::double precision, 1.0 / 3)) AS a_au,
               COALESCE(NULLIF(p.raw_row->>'pl_orbeccen', '')::double precision, 0) AS ecc
    ) a
    WHERE p.pl_name = l.pl_name
) t ON true
ON CONFLICT (pl_name, archive_field) DO NOTHING;

-- Guard: every listed planet exists in the snapshot, and every
-- starlight_test row really fails the test. Otherwise roll back.
DO $$
DECLARE
    missing int;
    weak int;
BEGIN
    SELECT count(*) INTO missing
    FROM archive_field_reclassifications r
    WHERE NOT EXISTS (SELECT 1 FROM planets_current p WHERE p.pl_name = r.pl_name);
    SELECT count(*) INTO weak
    FROM archive_field_reclassifications
    WHERE basis = 'starlight_test' AND (test_ratio IS NULL OR test_ratio <= 3);
    IF missing > 0 OR weak > 0 THEN
        RAISE EXCEPTION '131: % listed planets missing from planets_current, % starlight_test rows not above 3x',
            missing, weak;
    END IF;
END $$;

-- Same SQL as INSERT_RECLASSIFIED_SQL in etl/refresh_archive_promotes.py.
INSERT INTO planet_derived_measurements
    (pl_name, quantity, value, unc_hi, unc_lo, unit, model, bibcode, curator_note, provenance)
SELECT p.pl_name, r.reclassified_as, v.value, v.err1, abs(v.err2), 'K', NULL, v.bibcode,
       'NASA Exoplanet Archive default parameter set (pl_eqt). The archive files '
       'this self-luminous planet''s fitted effective temperature under '
       'equilibrium temperature; reclassified after review '
       '(archive_field_reclassifications).',
       'nasa_exoplanet_archive'
FROM archive_field_reclassifications r
JOIN planets_current p ON p.pl_name = r.pl_name
CROSS JOIN LATERAL (
    SELECT NULLIF(p.raw_row->>r.archive_field, '')::double precision                         AS value,
           NULLIF(p.raw_row->>(r.archive_field || 'err1'), '')::double precision             AS err1,
           NULLIF(p.raw_row->>(r.archive_field || 'err2'), '')::double precision             AS err2,
           COALESCE(NULLIF(p.raw_row->>(r.archive_field || 'lim'), '')::double precision, 0) AS lim,
           replace(substring(p.raw_row->>(r.archive_field || '_reflink') from 'abs/([^/]+)/abstract'),
                   '%26', '&')                                                               AS bibcode
) v
WHERE r.archive_field = 'pl_eqt'
  AND v.value IS NOT NULL
  AND v.lim = 0
  AND v.bibcode IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM planet_derived_measurements c
      WHERE c.provenance = 'curated'
        AND c.pl_name = p.pl_name
        AND c.quantity = r.reclassified_as
  )
ON CONFLICT (pl_name, quantity, bibcode) DO NOTHING;

COMMIT;

-- Verify (after applying):
--   -- 68 listed: expect starlight_test 58, required_luminosity 10
--   SELECT basis, count(*), min(test_ratio), max(test_ratio)
--   FROM archive_field_reclassifications GROUP BY basis;
--   -- archive effective temperatures added (68 minus the 9 with a curated
--   -- value: 51 Eri b, GJ 504 b, HD 95086 b, 2MASS J1207 b, HIP 65426 b,
--   -- kap And b, eps Ind A b, PDS 70 b, bet Pic d): expect about 59
--   SELECT count(*) FROM planet_derived_measurements
--   WHERE quantity = 'effective_temperature' AND provenance = 'nasa_exoplanet_archive';
--   -- GQ Lup b's A&A bibcode decoded: expect 2008A&A...484..281N
--   SELECT value, bibcode FROM planet_derived_measurements
--   WHERE pl_name = 'GQ Lup b' AND quantity = 'effective_temperature';
