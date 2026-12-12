# Data quality checks

Open questions about values we surface, found while working on the site. Each
entry names the system, what looks wrong, what we know so far, and the primary
source(s) to check. Close an entry by recording the resolution (paper table,
migration number) rather than deleting it.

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
