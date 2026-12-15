# Data quality checks

Open questions about values we surface, found while working on the site. Each
entry names the system, what looks wrong, what we know so far, and the primary
source(s) to check. Close an entry by recording the resolution (paper table,
migration number) rather than deleting it.

## Findings

Durable lessons about the NASA Exoplanet Archive, learned while working the
checks below. Each one names the evidence and where it was fixed.

### F1. Archive values copied once go stale (2026-12-12, check #1)

- The archive revises its default parameter set continuously, and the
  per-parameter reference moves with it. A one-time copy silently drifts.
- Evidence: migrations 086, 087 and 127 copied ~5,500 values (obliquity,
  stellar rotation, v sin i, orbital inclination) on or after 2026-05-29. By
  2026-12-12, about 280 had drifted: 104 now cite a different paper (about
  40 of them the same paper moving from arXiv to journal), 174 were new, 3
  had become upper limits, 4 belonged to planets no longer in the archive,
  and 1 had a revised value from the same paper. The case that exposed it:
  eps Ind A b's stellar rotation went from -35.732 d (Feng et al. 2019) to
  18.33 d (Sanghi et al. 2026).
- Second lesson from the same audit: the archive's reflink hrefs are
  URL-encoded, so A&A bibcodes arrive as `A%26A`. 137 copied rows stored
  them that way, and the web app's encoding turned them into broken ADS
  links. Decode `%26` before storing a bibcode.
- Rule going forward: never copy archive values; read them from the latest
  snapshot. Fixed first by migration 130 and a nightly refresh, then for
  good by migration 132 (the `archive_values` view).

### F2. `pl_eqt` holds effective temperatures for self-luminous planets (2026-12-12, check #5)

- The archive has no planet effective-temperature column. For young,
  self-luminous planets (almost all directly imaged) it stores the
  temperature fitted to the planet's own emission in `pl_eqt`, the
  equilibrium-temperature field, which is meant to be heating by starlight.
- Evidence: 68 planets in the 2026-12-12 snapshot. 58 have `pl_eqt` more
  than 3× the hottest temperature starlight could give them (zero albedo, at
  periastron: T_star × sqrt(R_star / 2a(1-e)), or 278.6 K × L^(1/4) /
  sqrt(a(1-e)) from luminosity): 56 imaged, plus eps Ind A b and bet Pic c,
  both since characterized from their own emission. 10 more imaged planets
  lack the stellar data for the test, but starlight would need hosts of
  1.8 L_sun to 22 million L_sun, around hosts the archive lists as brown
  dwarfs, a white dwarf, M dwarfs or B stars. Ratios run from 3.5× (bet Pic c) to about 1,000× (USco1556 b: 2,240 K where
  starlight gives about 2 K). Every other planet with a usable test sits at
  2.5× or below (1.84× among those whose orbit size came from Kepler's
  third law), so the gap is clean.
- The cited reference is not always the measurement. 51 Eri b's 807 ± 45 K
  cites Elliott et al. 2024 (PASA 41, 43), whose introduction quotes it from
  Brown-Sevilla et al. 2023 (petitRADTRANS fit to VLT/SPHERE spectra).
- Rule going forward: treat `pl_eqt` as an equilibrium temperature only
  after this test; values that fail it are effective temperatures, kept
  under that name with their citation.

### F3. The archive turns published ranges into midpoints (2026-12-14, check #5 part 2)

- When a paper gives a temperature range, the archive can store its midpoint
  as value ± half-width, a number that appears nowhere in the cited paper.
- Evidence: the citation audit of the 59 archive effective temperatures
  (47 papers, each verdict backed by a verbatim quote). 8 values are
  midpoints: bet Pic b (paper 1575 to 1650 K, archive 1612 K), GU Psc b
  (1000 to 1100, archive 1050 ± 50), ROXs 42 B b (1950 to 2000, archive
  1975 ± 25), 2M0437 b (1400 to 1500, archive 1450 ± 50), HIP 79098 AB b
  (2300 to 2600, archive 2450 ± 150), CWISEP 1935 b (360 to 420, archive
  390 ± 30), AF Lep b (best fits 1300 to 1500, adopted 1000 to 1700; archive
  1400 ± 300 matches neither) and WISPIT 2 c (1500 to 2600 across two model
  families, archive 2050 ± 550; the authors reject the hot family and prefer
  1754 ± 16 K).
- Related lessons from the same audit:
  - The cited paper is not always the measurement. GQ Lup b's value comes
    from Seifahrt et al. 2007. 2MASS J2250+2325 b's 1600 K was never
    measured: the cited paper assumed it from a general spectral-type to
    temperature table (Faherty et al. 2016, Table 19).
  - Method varies widely behind one column: spectral fits, retrievals,
    evolutionary models plus an assumed age, spectral-type conversions.
  - When a paper gives several fits, the archive sometimes takes one the
    authors call poor (HR 8799 b and c, Exo-REM).
  - Uncertainties sometimes differ from the paper (GSC 06214-00210 b, BD+60
    1417 b, HR 2562 B).
- Rule going forward: an archive value is checked against the text of its
  cited paper before we treat it as a measurement. A range is shown as the
  range, and a value the paper did not produce is not shown.

## Open

### 1. eps Ind A: negative stellar rotation period (found 2026-11-25)

- **What:** `planet_derived_measurements` holds `stellar_rotation_period =
  -35.732 d` (+0.006 / -0.003) for eps Ind A b, bibcode `2019MNRAS.490.5002F`,
  provenance `nasa_exoplanet_archive`. A negative period is not physical.
- **Known so far:**
  - The row came from migration 087 (2026-05-29), which copies
    `raw_row->>'st_rotp'` verbatim, so the archive's default set carried the
    negative value at that time.
  - As of 2026-11-25 the archive has no negative `st_rotp` anywhere. Its Feng
    et al. 2019 row now reads **+35.732 d**.
  - The archive default for eps Ind A is now **Sanghi et al. 2026: 18.33
    (+0.88 / -1.19) d**, about half of Feng's 35.7 d. Possibly one is an alias
    (half or double the true period) of the other.
- **Sources to check:**
  - Feng et al. 2019, MNRAS 490, 5002 (`2019MNRAS.490.5002F`): sign and
    origin of the 35.732 d value.
  - Sanghi et al. 2026, AJ 172, 115 (`2026AJ....172..115S`): the 18.33 d
    value and whether it addresses the 35.7 d one.
- **Wider check:** every row migration 087 promoted is a one-time copy, so any
  `st_rotp` the archive has revised since 2026-05-29 is stale here. Compare
  `planet_derived_measurements` against current `raw_row` values:
  ```sql
  SELECT raw_row->>'st_rotp', raw_row->>'st_rotp_reflink'
  FROM planets_current WHERE pl_name = 'eps Ind A b';
  ```
  The same staleness question applies to the other bulk promotes (086
  obliquity, 087 `st_vsin`).
- **Renderer impact:** none visible (spots are skipped for periods <= 0), but
  the value is shown in the Host-star rotation panel.
- **Audit 2026-12-12:** of ~5,500 rows copied by 086/087/127, ~280 had drifted
  (104 switched reference, 174 new, 3 now limits, 4 orphaned, 1 revised).
  Also found: 137 rows stored A&A bibcodes URL-encoded (`A%26A`), which the
  web app double-encodes into broken ADS links.
- **Applied 2026-12-12:** verified after apply: 2,332 inclination, 2,007
  v sin i, 911 rotation, 240 projected and 67 true obliquity rows; 0
  URL-encoded bibcodes; eps Ind A b now 18.33 d (2026AJ....172..115S).
- **Fix:** migration 130 re-derives all
  archive-provenance rows for the five quantities from the current snapshot
  and decodes the bibcodes; `etl/refresh_archive_promotes.py` repeats this
  nightly after the load (new step in `nightly.yml`). Curated rows untouched.
  Superseded by migration 132: archive values are now read from the latest
  snapshot through a view, and `etl/report_archive_values.py` only reports.
- **Follow-up (literature, not archive):** WASP-156 b projected obliquity
  moves 105.7° (Bourrier et al. 2023) → -8° (2026MNRAS.551ag996L) with the
  refresh. Polar vs aligned; check both primary sources.

### 2. b Cen AB: no stellar temperature (found 2026-11-25)

- **What:** `st_teff` is null in the archive's default set (Janson et al. 2021)
  while `st_spectype = B2.5 V` and `st_mass = 5.5`. The host renders with
  Sun-like colors instead of blue-white.
- **Sources to check:**
  - Janson et al. 2021, Nature 600, 231 (`2021Natur.600..231J`): Methods and
    Extended Data for a Teff.
  - If absent there, a stellar-parameter paper for b Cen (HIP 71865).
- **Open decision:** whether the renderer may fall back to a temperature
  estimated from spectral type (it already does this for companion stars),
  labeled as an estimate, when no measured Teff exists.

### 3. Very massive giants classified as "rocky" (found 2026-11-25)

- **What:** mu2 Sco b (14 M_Jup, 12.3 R_Earth) and b Cen AB b show
  `body: rocky`. This is our classifier, not the data.
- **Cause:** `classifyBody` (`web/src/procedural.ts`) and
  `body_type_from_density` (`api/scene.py`) check density first; anything
  >= 3 g/cm³ is "rocky". Giants near the deuterium-burning limit are
  compressed to 10+ g/cm³, so they land there. A rocky body cannot be ~12
  Earth radii. The API copy also drives the "survival" estimate.
- **Same root cause on the planet page:** "Beyond the basics" shows
  "Iron-dominated rocky", and the preview caption says "Frozen surface,
  possibly methane/N₂ ice." The composition line also reads "Density 2.45×
  Earth's (5.51 g/cc)": 5.51 is Earth's density, but the parenthetical reads
  as the planet's (13.5 g/cc in the stat card).
- **Fix direction:** check radius (or mass) before density. Needs a list of
  every planet the change reclassifies before it ships.
- **Source to confirm parameters:** Squicciarini et al. 2022, A&A 664, A9
  (`2022A&A...664A...9S`).

### 4. Sky model is mostly modeled but presented as Gaia (found 2026-11-25)

- **What:** the About page says starfields are generated "from Gaia DR3
  sources". The Gaia ETL keeps only stars brighter than apparent mag 10 from
  Earth; every fainter star is a procedural particle
  (`etl/build_galactic_particles.py`), and the Milky Way glow is a
  line-of-sight integration of Bland-Hawthorn & Gerhard 2016 density
  profiles. From distant (microlensing / bulge) vantages, nearly the whole
  sky is modeled. No in-scene disclosure or citation.
- **Tuned-for-looks parameters** (`api/starfield.py`), none disclosed:
  - dust opacity about 10× below the real midplane value, to keep the bulge
    visible from Sol;
  - generic 4-arm, 12° pitch spiral rather than measured arm geometry;
  - bulge weight 8× and component tints set by eye.
- **Fix direction:**
  - In-scene sky line, same idiom as "bodies exaggerated ~500×": bright
    stars from Gaia DR3; fainter stars and glow modeled (Bland-Hawthorn &
    Gerhard 2016); dust reduced for visibility. Correct the About page.
  - Replace the generic arms with measured arm parameters (e.g. Reid et al.
    2019, ApJ 885, 131).
  - Dust: keep reduced and labeled, or offer realistic dust as a view option.
- **Also affects:** any "toward the galactic center" collection caption.
  (Checked 2026-12-12: no such caption exists in `web/src` or `api/`.)
- **Done 2026-12-12 (disclosure):** the scene now shows a "Sky:" line under
  "Scale:" (Gaia DR3 for stars brighter than mag 10 from Earth; fainter stars
  and glow modeled on Bland-Hawthorn & Gerhard 2016, ARA&A 54, 529, DOI
  10.1146/annurev-astro-081915-023441; dust reduced ~10×; generic arms), and
  the About page's Methods paragraph says the same.
- **Still open:** measured spiral arms (Reid et al. 2019); a realistic-dust
  view option; the sky line is HTML only, so VR has no disclosure yet.

### 5. 51 Eri b: implausible equilibrium temperature (found 2026-11-25)

- **What:** `pl_eqt = 807 K` for a planet ~13 AU from an F0 star, where
  irradiation alone gives roughly 100-150 K. The value looks like an
  effective temperature (self-luminous glow) stored in the equilibrium
  field. Our curated effective temperature is 675 K.
- **To check:** the archive's `pl_eqt` reference for 51 Eri b and what that
  paper actually reports.
- **Renderer impact:** none now (a curated Teff takes precedence for color),
  but 807 K is what the stat card shows as "equilibrium temperature".
- **Found 2026-12-12:** not a one-off. The 807 K is 51 Eri b's effective
  temperature (Brown-Sevilla et al. 2023, quoted by Elliott et al. 2024), and
  67 other self-luminous planets have the same mix-up. See finding F2.
  Migration 131 lists all 68. ZTF J1230-2655 b (4.4×, no reference for its
  `pl_eqt`) is left out until its discovery paper (2025MNRAS.537.2112P) is
  checked; the nightly log flags it meanwhile.
- **Plan (part 1, labels):** a reviewed-list table of planets whose `pl_eqt`
  is an effective temperature; the nightly refresh copies those values into
  `effective_temperature` with their citation (curated rows win); the API
  stops reporting them as equilibrium temperature. New candidates are only
  flagged in the nightly log and join the list by migration after review
  (decided 2026-12-12: no automatic reclassification).
- **Applied 2026-12-14:** migration 131 (68 listed: 58 starlight test,
  10 required luminosity; 59 archive effective temperatures added, 9
  planets keep their curated value). The refresh module's dry run then
  reported no changes and one candidate, ZTF J1230-2655 b, as expected.
- **Plan (part 2, citations, before release):** find which of the 56 cited
  papers only quote the value, and chase each to its primary source.
- **Part 2 audit done 2026-12-14:** 47 papers, 59 values, each verdict
  backed by a quote. 41 fine, 8 midpoints of a published range (finding F3),
  GQ Lup b quoted from Seifahrt et al. 2007, 2MASS J2250+2325 b never
  measured (assumed input), 8 not yet checkable (Michel & Mugrauer 2024's
  online Table 4 for 7 planets; MWC 758 c's methods). Patching these into
  the copy would have needed another exception, so the process was fixed
  first: migration 132 separates the archive (a view), our reviews (a
  table) and curated values, and one view decides what is shown. The
  review data follows in its own migration once the open items are settled
  (HR 8799 b/c model choice included).
- **Separate, not part of this fix:** 15 transit planets have `pl_eqt` at
  1.5-2.5× the starlight limit, most with no reference (likely computed by
  the archive). The composite table may mix stellar radius, orbit and
  temperature from different papers. HR 5183 b (2.1×) is explained by its
  e = 0.84 orbit.
- **Also found:** the planet page's "Equilibrium temperature" row shows no
  citation for any planet; the `pl_eqt` reference never reaches the API.

### 6. Browser and API body classifiers disagree (found 2026-11-25)

- **What:** `classifyBody` (`web/src/procedural.ts`) uses density cutoffs
  3.0 / 0.5 g/cm³ and radius fallback < 1.6 rocky, > 4.0 giant;
  `body_type_from_density` (`api/scene.py`) uses 4.0 / 1.5 g/cm³ and
  < 1.6 rocky, < 4.0 icy. The same planet can be "rocky" in the preview and
  "icy" in the 3D info panel. Both now share the giant radius (>= 6 R_Earth)
  and mass-only (>= 95 M_Earth) rules.
- **Decision needed:** which cutoffs to keep, ideally tied to a published
  mass-radius / composition boundary, then make both match.

### 7. Curation candidates for planet appearance (found 2026-11-25)

Values that would replace a modeled color with a measured one. Measured data
only: no estimates (e.g. no mass-luminosity estimates for microlensing hosts).

- **LTT 9779 b:** published high geometric albedo (~0.8, CHEOPS secondary
  eclipse; Hoyer et al. 2023). Today it renders as a dark, rust-colored hot
  Neptune; with the measured albedo it would render bright.
- **mu2 Sco b:** young, self-luminous giant with no curated effective
  temperature, so it renders as a cold class II giant. Source: Squicciarini
  et al. 2022 (`2022A&A...664A...9S`).
- **b Cen AB b:** same gap (Janson et al. 2021, `2021Natur.600..231J`).

## Resolved

- **mu2 Sco b / b Cen AB b classified "rocky"** (item 3 above, classifier
  part): giants >= 6 R_Earth and mass-only objects >= 95 M_Earth now classify
  as giants in both classifiers (2026-11-25). The composition-line wording
  ("Density 2.45× Earth's (5.51 g/cc)") is still open.
- **"Beyond the basics" card treats dense giants as rocky** (item 3, planet
  page part, 2026-12-12): `web/src/lib/derived.ts` now applies the same
  giant-by-size rules (>= 6 R_Earth, or mass-only >= 95 M_Earth) before
  density in the composition, surface-gravity and atmospheric-chemistry
  facts. mu2 Sco b now reads "Massive, compressed gas giant" with no surface
  gravity; mass-only giants (51 Eri b) get atmospheric chemistry instead of
  surface conditions. Wording now reads "Density 2.45× Earth's (Earth: 5.51
  g/cc)". Giants of 0.5-1.5 g/cc now read "Gas giant" instead of "Gas/ice
  giant" or "Water/ice world".
