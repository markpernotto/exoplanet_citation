import { useEffect, useRef, useState } from 'react';
import type { BinaryCompanion, PlanetDetail, PlanetSummary } from '../api';
import { type EffectiveTemp, computedEquilibriumTemp, estimateStarRadiusRsun, estimateStarTeff, measuredBodyColor, planetVisual, shadeHex, shiftTowardRed, spectralTypeToColor, starDisplayColor, teffToRgbHex, tintStarHex } from '../procedural';
import { useSvgZoomPan, type ViewBox } from '../lib/useSvgZoomPan';
import UfoFlyby from './UfoFlyby';

type Props = {
  planet: PlanetDetail;
  siblings?: PlanetSummary[] | null;
  companions?: BinaryCompanion[];
  // System distance in parsecs (from Gaia or planet.sy_dist) — needed to
  // convert each companion's separation_arcsec into AU so we can decide
  // whether to draw it inside or outside the planet's orbit ellipse.
  distancePc?: number | null;
  /** Effective temperature (K) for self-luminous planets, one value or a
      published range; same value the 3D scene uses for the planet's color. */
  effectiveTempK?: EffectiveTemp | null;
  /** Curated albedo (and blue-reflection tint), same as the 3D body uses. */
  albedo?: { value: number; reflectionTint: string | null } | null;
  /** Atmosphere color from detected molecules, same as the 3D haze layer. */
  atmosphereTint?: string;
};

// Companion star color, computed exactly as the 3D scene does (spectral-type
// base color + representative-temperature tint), so the two views agree.
function companionColor(spectype: string | null): string {
  return tintStarHex(spectralTypeToColor(spectype), estimateStarTeff(spectype));
}

// Recover a semi-major axis when only the orbital period is recorded. Some
// catalog rows (NY Vir c, Kepler-451 c/d, ...) carry a period but no AU value,
// which used to disable the multi-orbit modal entirely. Kepler's third law for
// a 1 M_sun host: a (AU) = (T_years)^(2/3). The multi-orbit view is a
// relative-scale picture, so the 1 M_sun assumption is good enough for layout.
function effectiveOrbsmaxAU(
  a: number | null | undefined,
  periodDays: number | null | undefined,
): number | null {
  if (a != null && a > 0) return a;
  if (periodDays == null || periodDays <= 0) return null;
  const periodYears = periodDays / 365.25;
  return Math.cbrt(periodYears * periodYears);
}

// Plain-English kind for the companion-label suffix. Defaults to "star" so the
// user can never confuse an uppercase companion letter ("B", "C") with the
// lowercase planet letter ("b", "c") in the same system.
function companionKind(spectype: string | null): string {
  if (!spectype) return 'star';
  const letter = spectype.trim().charAt(0).toUpperCase();
  if (letter === 'L' || letter === 'T' || letter === 'Y') return 'brown dwarf';
  if (letter === 'D') return 'white dwarf';
  if (letter === 'M') return 'red dwarf';
  return 'star';
}

// AU conversions for real-size mode (1 solar radius = 0.00465 AU;
// 1 Earth radius = 4.259×10⁻⁵ AU).
const SOLAR_RADII_IN_AU = 0.00465;
const EARTH_RADII_IN_AU = 4.259e-5;

// Animation time in seconds, pausable. When `running` is false, t freezes at
// its current value; when running resumes, t picks up from where it left off
// (rather than jumping ahead by the duration of the pause).
// Respects prefers-reduced-motion: returns 0 forever (planet pinned at periapsis).
function useAnimationTime(running: boolean): number {
  const [t, setT] = useState(0);
  const accumulatedRef = useRef(0);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!running) return;
    const startWall = performance.now();
    let raf: number;
    const tick = (now: number) => {
      setT(accumulatedRef.current + (now - startWall) / 1000);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      // Bank the elapsed time so the next run resumes from here.
      accumulatedRef.current += (performance.now() - startWall) / 1000;
    };
  }, [running]);
  return t;
}

// Solve Kepler's equation M = E - e·sin(E) for E by Newton-Raphson iteration.
// Converges to ~1e-15 in 5-8 iterations for any e < ~0.95. We clamp eccentricity
// upstream so this is always well-behaved.
function solveKeplerEquation(meanAnomaly: number, eccentricity: number): number {
  let E = meanAnomaly;
  for (let i = 0; i < 8; i++) {
    const f = E - eccentricity * Math.sin(E) - meanAnomaly;
    const fp = 1 - eccentricity * Math.cos(E);
    E -= f / fp;
  }
  return E;
}

// Map real orbital period (in days) → wall-clock animation duration (seconds).
// Logarithmic so all orbits feel watchable: 0.1d→5s, 1d→7s, 10d→11s,
// 100d→15s, 1000d→19s, 10000d→23s. Capped at 5..30 seconds.
function orbitAnimationSeconds(periodDays: number | null): number {
  if (periodDays == null || periodDays <= 0) return 12;
  return Math.max(5, Math.min(30, Math.log10(Math.max(0.1, periodDays)) * 4 + 7));
}

function formatPeriod(days: number): string {
  if (days < 1) return `${(days * 24).toFixed(1)} hr`;
  if (days < 365) return `${days.toFixed(1)} days`;
  return `${(days / 365.25).toFixed(2)} yr`;
}

export default function PlanetCard({ planet, siblings, companions, distancePc, effectiveTempK, albedo, atmosphereTint }: Props) {
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [realSize, setRealSize] = useState(false);
  const t = useAnimationTime(!paused);
  // Catalog pl_eqt, or computed from the star and orbit when it's missing.
  // Not for a self-luminous planet whose archive pl_eqt was reclassified
  // (finding F2): starlight is not what sets its temperature, so a computed
  // value would be wrong, and with no effective temperature it stays unknown.
  const eqtComputed = planet.pl_eqt == null && !planet.pl_eqt_reclassified
    ? computedEquilibriumTemp(planet.st_teff, planet.st_rad, planet.pl_orbsmax)
    : null;
  const baseVisual = planetVisual(
    planet.pl_eqt ?? eqtComputed, planet.pl_dens, planet.pl_rade,
    effectiveTempK ?? null, planet.pl_bmasse, eqtComputed != null,
  );
  // Measured reflectance (albedo, blue-reflection tint) where curated.
  const visual = {
    ...baseVisual,
    fillColor: measuredBodyColor(baseVisual.fillColor, albedo?.value ?? null, albedo?.reflectionTint ?? null),
  };
  const hazeColor = atmosphereTint ?? visual.fillColor;
  // Same color the 3D scene renders for this star (procedural.ts).
  const star = starDisplayColor(planet.st_teff);

  // ESC key closes the expanded view; lock body scroll while open.
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [expanded]);

  // Orbit parameters from the data, with safe defaults.
  const period = planet.pl_orbper;
  const eccentricity = Math.max(0, Math.min(0.95, planet.pl_orbeccen ?? 0));
  const animSec = orbitAnimationSeconds(period);

  // Mean anomaly progresses linearly with time; eccentric anomaly does not.
  // If we have no period data, pin the planet at periapsis (M=0) instead of
  // animating — animating a planet without an orbit path looks broken.
  const M = period != null ? (2 * Math.PI * t) / animSec : 0;
  const E = solveKeplerEquation(M, eccentricity);

  // Sizing — uses real radius data so planet/star ratio reflects reality.
  // 1 solar radius ≈ 109 Earth radii, so a Jupiter (12 R⊕) around a Sun-like
  // star is ~9× smaller than its host. Naïve scaling rendered them at 1:1.
  // Fix: derive starRadius from st_rad (compressed via power 0.4 so giants
  // don't blot out the canvas), then size the planet as a fraction of the
  // star using the actual planet/star radius ratio, sqrt-compressed so tiny
  // planets stay visible and large ratios don't get clipped.
  const SOLAR_TO_EARTH_RADII = 109.2;
  const stRad = planet.st_rad ?? 1.0;
  const starRadius = Math.max(8, Math.min(40, 26 * Math.pow(Math.max(0.05, stRad), 0.4)));
  const planetRadius = (() => {
    if (planet.pl_rade == null) return Math.max(5, starRadius * 0.3);
    const ratio = planet.pl_rade / (stRad * SOLAR_TO_EARTH_RADII);
    return Math.max(5, Math.min(22, starRadius * Math.sqrt(Math.max(0, ratio)) * 1.2));
  })();

  // Orbit sizing: scale up so periapsis always clears the star, no upper cap
  // on the orbit size. ViewBox grows to fit the full orbit. For very-eccentric
  // orbits (HD 80606 b's e=0.93 produces an orbit ~12× wider than a circular
  // one of the same star), the SVG itself becomes wider — capturing the full
  // dramatic range of the planet's path.
  const minPeriapsisClearance = starRadius + planetRadius + 8;
  const naturalA = 100;
  const xPadding = 35;
  const orbitSemiMajor = Math.max(
    naturalA,
    minPeriapsisClearance / Math.max(0.05, 1 - eccentricity),
  );

  // Real-size display radii — only meaningful in expanded modal.
  // Orbit stays the same; just the visual star/planet circles scale to truth.
  const canRealSize = planet.pl_orbsmax != null && planet.pl_orbsmax > 0;
  const singlePxPerAU = canRealSize ? orbitSemiMajor / planet.pl_orbsmax! : null;
  const displayStarRadius = (realSize && singlePxPerAU != null)
    ? Math.max(1, stRad * SOLAR_RADII_IN_AU * singlePxPerAU)
    : starRadius;
  const displayPlanetRadius = (realSize && singlePxPerAU != null && planet.pl_rade != null)
    ? Math.max(2, planet.pl_rade * EARTH_RADII_IN_AU * singlePxPerAU)
    : planetRadius;

  const sqrtOneMinusE2 = Math.sqrt(1 - eccentricity * eccentricity);
  const orbitSemiMinor = orbitSemiMajor * sqrtOneMinusE2;
  const apoapsisDistance = orbitSemiMajor * (1 + eccentricity);
  const periapsisDistance = orbitSemiMajor * (1 - eccentricity);

  // ViewBox: focus on right-of-center, apoapsis fits to its left, periapsis
  // to its right, equal padding both sides. When wide-binary companions are
  // recorded for this system, expand the canvas so they have a ring of space
  // just outside the orbit ellipse to sit in (with room for labels below).
  //
  // For circumbinary systems (cb_flag === 1) the inner-binary partner is
  // already rendered as the second star of the central pair; filtering it
  // out of the outer-companions list here avoids double-counting (a real
  // bug noticed against BEBOP-3 / BEBOP-4 in June 2026, where the inner Ab
  // companion was also being drawn as an outer "third sun").
  const outerCompanions = ((planet.cb_flag === 1)
    ? (companions ?? []).filter((c) => !c.inner_binary)
    : (companions ?? []));
  const hasCompanions = outerCompanions.length > 0;
  const COMPANION_BUFFER = 35;
  const COMPANION_LABEL_PAD = 36;
  const companionR = apoapsisDistance + COMPANION_BUFFER;
  const companionReach = hasCompanions ? companionR + COMPANION_LABEL_PAD : 0;
  const reachLeft = Math.max(apoapsisDistance + xPadding, companionReach);
  const reachRight = Math.max(periapsisDistance + xPadding, companionReach);
  const reachVert = Math.max(170, orbitSemiMinor + 50, companionReach);
  const viewBoxWidth = Math.max(320, reachLeft + reachRight);
  const viewBoxHeight = Math.max(340, 2 * reachVert);
  const focusX = reachLeft;
  const focusY = viewBoxHeight / 2 - 5;
  const ellipseCx = focusX - orbitSemiMajor * eccentricity;
  const ellipseCy = focusY;

  // Planet position. E=0 = periapsis (right, closest); E=π = apoapsis (left, farthest).
  const planetX = focusX + orbitSemiMajor * (Math.cos(E) - eccentricity);
  const planetY = focusY + orbitSemiMinor * Math.sin(E);

  // Dayside lighting always faces the star (physically correct).
  const dx = focusX - planetX;
  const dy = focusY - planetY;
  const dist = Math.hypot(dx, dy) || 1;
  const litX = 50 + (dx / dist) * 30;
  const litY = 50 + (dy / dist) * 30;

  const id = planet.pl_name.replace(/[^a-zA-Z0-9]/g, '_');

  // Circumbinary: two stars orbit each other at the shared focus.
  const isBinary = planet.cb_flag === 1;
  // Secondary of a circumbinary pair, matching the 3D scene's BinaryPhotospheres.
  const star2Color = tintStarHex(
    shiftTowardRed(teffToRgbHex(planet.st_teff)),
    planet.st_teff != null ? planet.st_teff * 0.65 : 5778,
  );
  const cbSep = starRadius;
  const cbStarR = Math.max(4, displayStarRadius * 0.70);
  const cbAngle = (2 * Math.PI * t) / Math.max(1, animSec / 4);
  const cbStar1 = { x: focusX + cbSep * Math.cos(cbAngle), y: focusY + cbSep * Math.sin(cbAngle) };
  const cbStar2 = { x: focusX - cbSep * Math.cos(cbAngle), y: focusY - cbSep * Math.sin(cbAngle) };

  const singleNaturalVB: ViewBox = { x: 0, y: 0, w: viewBoxWidth, h: viewBoxHeight };

  const singleOrbitContent = (
      <>
        <defs>
          {/* Star, matching the 3D view's far-away look: a centered,
              saturated white-hot disc that takes on the star's color only
              toward the edge (an emitter, not a lit ball), plus glare that
              starts just inside the rim so the edge isn't a hard circle. */}
          <radialGradient id={`star-${id}`} cx="50%" cy="50%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
            <stop offset="55%" stopColor="#ffffff" stopOpacity="1" />
            <stop offset="100%" stopColor={star} stopOpacity="1" />
          </radialGradient>
          {/* Glare: the corona circle is 2.6× the disc, so the rim sits at
              ~38%. Opaque-ish just inside the rim, fading outward. */}
          <radialGradient id={`corona-${id}`} cx="50%" cy="50%">
            <stop offset="30%" stopColor={star} stopOpacity="0" />
            <stop offset="38%" stopColor={star} stopOpacity="0.75" />
            <stop offset="55%" stopColor={star} stopOpacity="0.28" />
            <stop offset="100%" stopColor={star} stopOpacity="0" />
          </radialGradient>
          {isBinary && (
            <>
              <radialGradient id={`star2-${id}`} cx="50%" cy="50%">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
                <stop offset="45%" stopColor="#ffffff" stopOpacity="1" />
                <stop offset="100%" stopColor={star2Color} stopOpacity="1" />
              </radialGradient>
              <radialGradient id={`corona2-${id}`} cx="50%" cy="50%">
                <stop offset="30%" stopColor={star2Color} stopOpacity="0" />
                <stop offset="38%" stopColor={star2Color} stopOpacity="0.75" />
                <stop offset="55%" stopColor={star2Color} stopOpacity="0.28" />
                <stop offset="100%" stopColor={star2Color} stopOpacity="0" />
              </radialGradient>
            </>
          )}

          {/* Planet: dayside facing the star, nightside opposite. A soft
              terminator into a dimmed (not black) night side: no specular
              dot and no dark outline, so the body reads as a planet rather
              than a lit plastic ball. */}
          <radialGradient id={`planet-${id}`} cx={`${litX}%`} cy={`${litY}%`} r="85%">
            <stop offset="0%" stopColor={shadeHex(visual.fillColor, 0.18)} />
            <stop offset="40%" stopColor={visual.fillColor} />
            <stop offset="100%" stopColor={shadeHex(visual.fillColor, -0.62)} />
          </radialGradient>

          {visual.bodyType !== 'uncertain' && (
            <radialGradient id={`haze-${id}`} cx="50%" cy="50%">
              <stop offset="85%" stopColor={hazeColor} stopOpacity="0" />
              <stop offset="98%" stopColor={hazeColor} stopOpacity="0.45" />
              <stop offset="100%" stopColor={hazeColor} stopOpacity="0" />
            </radialGradient>
          )}

          {visual.bodyType === 'gas_giant' && (
            <linearGradient id={`bands-${id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor="rgba(255,255,255,0.00)" />
              <stop offset="14%"  stopColor="rgba(255,255,255,0.12)" />
              <stop offset="30%"  stopColor="rgba(0,0,0,0.14)" />
              <stop offset="44%"  stopColor="rgba(255,255,255,0.10)" />
              <stop offset="58%"  stopColor="rgba(0,0,0,0.12)" />
              <stop offset="74%"  stopColor="rgba(255,255,255,0.10)" />
              <stop offset="90%"  stopColor="rgba(0,0,0,0.10)" />
              <stop offset="100%" stopColor="rgba(255,255,255,0.00)" />
            </linearGradient>
          )}

          {visual.rangeColor && (
            <linearGradient id={`range-${id}`} x1="0" y1="0" x2="0" y2="1">
              {[0, 14, 22, 30, 44, 52, 58, 74, 82, 90, 100].map((o, i) => (
                <stop key={o} offset={`${o}%`} stopColor={visual.rangeColor} stopOpacity={i % 3 === 1 ? 0.75 : 0} />
              ))}
            </linearGradient>
          )}

          {visual.glow && (
            <radialGradient id={`glow-${id}`} cx="50%" cy="50%">
              <stop offset="0%" stopColor={visual.fillColor} stopOpacity="0.55" />
              <stop offset="60%" stopColor={visual.fillColor} stopOpacity="0.18" />
              <stop offset="100%" stopColor={visual.fillColor} stopOpacity="0" />
            </radialGradient>
          )}

          <clipPath id={`planet-clip-${id}`}>
            <circle cx={planetX} cy={planetY} r={displayPlanetRadius} />
          </clipPath>

          {/* One corona gradient per companion — its color depends on spectral
              type so brown dwarfs glow red, M-companions orange, etc. */}
          {hasCompanions && outerCompanions.map((c, i) => (
            <radialGradient
              key={`comp-corona-def-${i}`}
              id={`comp-corona-${id}-${i}`}
              cx="50%" cy="50%"
            >
              <stop offset="0%" stopColor={companionColor(c.component_spectype)} stopOpacity="0.55" />
              <stop offset="45%" stopColor={companionColor(c.component_spectype)} stopOpacity="0.18" />
              <stop offset="100%" stopColor={companionColor(c.component_spectype)} stopOpacity="0" />
            </radialGradient>
          ))}
        </defs>

        {/* The orbit ellipse — Kepler's first law: ellipse with star at one focus.
            Always shown so every planet has a visible orbital path, even if we
            don't have period/animation data for it. */}
        <ellipse
          cx={ellipseCx}
          cy={ellipseCy}
          rx={orbitSemiMajor}
          ry={orbitSemiMinor}
          fill="none"
          stroke={star}
          strokeOpacity="0.28"
          strokeWidth="1"
          strokeDasharray="2,4"
          vectorEffect="non-scaling-stroke"
        />
        {period == null && (
          <text x={focusX} y={focusY - orbitSemiMinor - 18} textAnchor="middle"
                fill="#9099aa" fontSize="11" fontFamily="-apple-system, sans-serif" opacity="0.6">
            no orbital data — orbit shape is symbolic
          </text>
        )}

        {/* Wide-binary / triple-star companions. The planet orbits the primary
            only. Two placement regimes:
            • When the companion's projected separation is INSIDE the planet's
              orbit (sepAU < pl_orbsmax — VHS J125601, ITG 15) we draw it at
              its true proportional radius inside the ellipse.
            • Otherwise (the typical wide-binary case where companions are at
              tens-to-hundreds of AU vs sub-AU planet orbits), we park them
              just outside the orbit ring at a symbolic fixed offset.
            Direction always follows the catalog position angle (north = up).
            Each companion gets a soft corona halo + "· kind" suffix label. */}
        {hasCompanions && outerCompanions.map((c, i) => {
          const paDeg = c.position_angle_deg;
          const paRad = paDeg != null
            ? (paDeg * Math.PI) / 180
            : (i / Math.max(1, outerCompanions.length)) * 2 * Math.PI;
          const sepAU = c.separation_arcsec != null && distancePc != null
            ? c.separation_arcsec * distancePc
            : null;
          // Use effective semi-major axis (falls back to Kepler-from-period
          // for AU-less catalog rows like NY Vir c). Without this, those
          // planets would always read as "companion is outside the orbit".
          const planetA = effectiveOrbsmaxAU(planet.pl_orbsmax, planet.pl_orbper);
          const insideOrbit = sepAU != null && planetA != null
            && sepAU < planetA;
          // Floor for inside-orbit placement: keep companion clear of the
          // host star's visual disc (starRadius) + its own corona (radius 15).
          // For VHS J125601.92-125723.9 b the true proportional position is
          // 26px from focus — well inside the host's ~26px starRadius — so
          // the companion would visually melt into the host without this.
          const insideOrbitFloor = displayStarRadius + 18;
          const compR = insideOrbit
            ? Math.max(insideOrbitFloor, (sepAU! / planetA!) * orbitSemiMajor)
            : companionR;
          const cx = focusX + compR * Math.sin(paRad);
          const cy = focusY - compR * Math.cos(paRad);
          const color = companionColor(c.component_spectype);
          const kind = companionKind(c.component_spectype);
          const titleSuffix = c.component_spectype ? ` (${c.component_spectype})` : '';
          // Real-size mode: shrink the companion disc to its true proportional
          // radius. We don't have a measured radius for binary companions in
          // the catalog, so estimate from spectral type (M-dwarf ~ 0.3 Rsun,
          // brown dwarf ~ 0.1 Rsun, etc.). Same singlePxPerAU used by the
          // host star, so the host and companion read at consistent scale.
          // In the default (non-realSize) symbolic view we keep the prior
          // fixed sizes so a small companion doesn't disappear.
          // Fall back to the host's own radius when the companion's
          // spectral type is unknown — caps the guess at "no bigger than the
          // primary," which is true for the overwhelming majority of binary
          // companions in exoplanet host systems.
          const companionRsun = estimateStarRadiusRsun(c.component_spectype, stRad);
          const displayCompanionRadius = (realSize && singlePxPerAU != null)
            ? Math.max(1, companionRsun * SOLAR_RADII_IN_AU * singlePxPerAU)
            : 5.5;
          // Corona scales with the disc but with a floor so the halo doesn't
          // vanish for very small companions in real-size mode.
          const displayCompanionCorona = realSize
            ? Math.max(displayCompanionRadius * 2.6, 4)
            : 15;
          return (
            <g key={c.component_designation}>
              <circle cx={cx} cy={cy} r={displayCompanionCorona} fill={`url(#comp-corona-${id}-${i})`} />
              <circle cx={cx} cy={cy} r={displayCompanionRadius} fill={color} opacity={0.95}>
                <title>{c.component_designation}{titleSuffix} — {kind}{c.inner_binary ? ' (inner-binary partner)' : ''}; {planet.pl_name} {planet.cb_flag === 1 ? 'orbits the close inner binary' : 'orbits the primary only'}{!c.inner_binary && insideOrbit ? ' — companion is inside the orbit' : ''}</title>
              </circle>
              <text x={cx} y={cy + 22} textAnchor="middle" fill="#9099aa"
                    fontSize="10" fontFamily="-apple-system, sans-serif">
                {c.component_designation}
                <tspan fill="#7d8595"> · {kind}</tspan>
              </text>
            </g>
          );
        })}

        {/* Host star — single or circumbinary pair orbiting their common focus */}
        {isBinary ? (
          <>
            <circle cx={cbStar1.x} cy={cbStar1.y} r={cbStarR} fill={`url(#star-${id})`}>
              <title>Primary star: {planet.hostname} A</title>
            </circle>
            <circle cx={cbStar2.x} cy={cbStar2.y} r={cbStarR * 0.82} fill={`url(#star2-${id})`}>
              <title>Companion star: {planet.hostname} B — {planet.pl_name} orbits both stars</title>
            </circle>
            <circle cx={cbStar1.x} cy={cbStar1.y} r={cbStarR * 2.6} fill={`url(#corona-${id})`}
                    style={{ mixBlendMode: 'screen', pointerEvents: 'none' }} />
            <circle cx={cbStar2.x} cy={cbStar2.y} r={cbStarR * 0.82 * 2.6} fill={`url(#corona2-${id})`}
                    style={{ mixBlendMode: 'screen', pointerEvents: 'none' }} />
          </>
        ) : (
          <>
            <circle cx={focusX} cy={focusY} r={displayStarRadius} fill={`url(#star-${id})`}>
              <title>Host star: {planet.hostname} ({planet.st_spectype ?? 'spectral type unknown'})</title>
            </circle>
            <circle cx={focusX} cy={focusY} r={displayStarRadius * 2.6} fill={`url(#corona-${id})`}
                    style={{ mixBlendMode: 'screen', pointerEvents: 'none' }} />
          </>
        )}

        {/* Planet — order: glow halo → body → bands → atmospheric haze */}
        {visual.glow && (
          <circle cx={planetX} cy={planetY} r={displayPlanetRadius + 8} fill={`url(#glow-${id})`} />
        )}
        <circle cx={planetX} cy={planetY} r={displayPlanetRadius} fill={`url(#planet-${id})`}>
          <title>{visual.description}</title>
        </circle>
        {visual.bodyType === 'gas_giant' && (
          <rect
            x={planetX - displayPlanetRadius}
            y={planetY - displayPlanetRadius}
            width={displayPlanetRadius * 2}
            height={displayPlanetRadius * 2}
            fill={`url(#bands-${id})`}
            clipPath={`url(#planet-clip-${id})`}
          />
        )}
        {visual.rangeColor && (
          // Published temperature range: alternate bands take the color of
          // the range's top end (the body is the bottom end).
          <rect
            x={planetX - displayPlanetRadius}
            y={planetY - displayPlanetRadius}
            width={displayPlanetRadius * 2}
            height={displayPlanetRadius * 2}
            fill={`url(#range-${id})`}
            clipPath={`url(#planet-clip-${id})`}
          />
        )}
        {visual.bodyType !== 'uncertain' && (
          <circle cx={planetX} cy={planetY} r={displayPlanetRadius + 1} fill={`url(#haze-${id})`} />
        )}

        {/* Star name label, fixed at focus */}
        <text x={focusX} y={focusY + (isBinary ? cbSep + cbStarR + 18 : displayStarRadius + 22)} textAnchor="middle"
              fill="#9099aa" fontSize="11" fontFamily="-apple-system, sans-serif">
          {planet.hostname}{isBinary ? ' AB' : ''}
        </text>
      </>
  );

  const orbitSvg = (
    <svg viewBox={`0 0 ${viewBoxWidth} ${viewBoxHeight}`} width="100%" style={{ display: 'block' }} role="img"
         aria-label={`Animated visualization of ${planet.pl_name} orbiting host star ${planet.hostname}`}>
      {singleOrbitContent}
    </svg>
  );

  // Multi-planet system view: data + content for use inside the modal, only
  // when we have at least one sibling with a known semi-major axis. Orbits are
  // scaled to true AU — astronomically faithful, so a hot Jupiter at 0.05 AU
  // really does become a dot next to a cold Jupiter at 5 AU. The user can
  // scroll to zoom in on the inner system in the modal.
  const multiOrbit = (() => {
    // A "sibling with an orbit" used to mean only those carrying pl_orbsmax;
    // now also accepts pl_orbper-only rows (we derive AU via Kepler's third
    // law). Same for the focal planet — its multi-orbit early-return no longer
    // fires for period-only catalog entries like NY Vir c or Kepler-451 c/d.
    const focalA = effectiveOrbsmaxAU(planet.pl_orbsmax, planet.pl_orbper);
    if (focalA == null) return null;
    const sibsWithEff = (siblings ?? [])
      .map((s) => ({ s, eff: effectiveOrbsmaxAU(s.pl_orbsmax, s.pl_orbper) }))
      .filter((x): x is { s: PlanetSummary; eff: number } => x.eff != null);
    if (sibsWithEff.length === 0) return null;

    type Orbiter = {
      key: string;
      name: string;
      isPrimary: boolean;
      a: number;
      e: number;
      period: number | null;
      eqt: number | null;
      dens: number | null;
      rade: number | null;
      mass: number | null;
      eqtComputed?: boolean;
    };

    const orbiters: Orbiter[] = [
      {
        key: id,
        name: planet.pl_name,
        isPrimary: true,
        a: focalA,
        e: Math.max(0, Math.min(0.95, planet.pl_orbeccen ?? 0)),
        period: planet.pl_orbper,
        eqt: planet.pl_eqt,
        dens: planet.pl_dens,
        rade: planet.pl_rade,
        mass: planet.pl_bmasse,
      },
      ...sibsWithEff.map(({ s, eff }) => ({
        key: s.pl_name.replace(/[^a-zA-Z0-9]/g, '_'),
        name: s.pl_name,
        isPrimary: false,
        a: eff,
        e: Math.max(0, Math.min(0.95, s.pl_orbeccen ?? 0)),
        period: s.pl_orbper,
        eqt: s.pl_eqt ?? computedEquilibriumTemp(planet.st_teff, planet.st_rad, s.pl_orbsmax),
        eqtComputed: s.pl_eqt == null,
        dens: null as number | null,
        rade: s.pl_rade,
        mass: s.pl_bmasse,
      })),
    ];

    // Canvas extents in AU: leftward extent = max apoapsis, rightward extent = max periapsis.
    // (All orbits oriented with periapsis on the +x side; we don't have
    // argument-of-periapsis data to do anything more honest about orientation.)
    const maxApoAU = Math.max(...orbiters.map((o) => o.a * (1 + o.e)));
    const maxPeriAU = Math.max(...orbiters.map((o) => o.a * (1 - o.e)));
    const maxMinorAU = Math.max(...orbiters.map((o) => o.a * Math.sqrt(1 - o.e * o.e)));

    const targetWidth = 1400;
    // When wide companions exist, reserve a ~60px ring of empty space outside
    // the outermost orbit so they have somewhere to sit + room for labels.
    const compExtraPad = hasCompanions ? 60 : 0;
    const xPad = 60 + compExtraPad;
    const yPad = 60 + compExtraPad;
    const pxPerAU = (targetWidth - 2 * xPad) / (maxApoAU + maxPeriAU);
    const focusX = xPad + maxApoAU * pxPerAU;
    const viewBoxHeight = Math.max(420, 2 * maxMinorAU * pxPerAU + 2 * yPad);
    const focusY = viewBoxHeight / 2;
    const multiCompanionR = maxApoAU * pxPerAU + 35;

    // Star radius for this view — real AU scale when realSize is on.
    const multiStarRadius = realSize
      ? Math.max(1, stRad * SOLAR_RADII_IN_AU * pxPerAU)
      : starRadius;

    // Binary helpers for multi-orbit.
    const multiCbSep = starRadius;
    const multiCbStarR = Math.max(4, multiStarRadius * 0.70);
    const primaryAnimSec = orbitAnimationSeconds(orbiters[0].period);
    const multiCbAngle = (2 * Math.PI * t) / Math.max(1, primaryAnimSec / 4);
    const multiStar1 = { x: focusX + multiCbSep * Math.cos(multiCbAngle), y: focusY + multiCbSep * Math.sin(multiCbAngle) };
    const multiStar2 = { x: focusX - multiCbSep * Math.cos(multiCbAngle), y: focusY - multiCbSep * Math.sin(multiCbAngle) };

    // Pre-compute per-orbiter geometry + visuals.
    const drawn = orbiters.map((o) => {
      const animSec = orbitAnimationSeconds(o.period);
      const M = o.period != null ? (2 * Math.PI * t) / animSec : 0;
      const E = solveKeplerEquation(M, o.e);
      const orbitA = o.a * pxPerAU;
      const orbitB = orbitA * Math.sqrt(1 - o.e * o.e);
      const ellipseCx = focusX - orbitA * o.e;
      const planetX = focusX + orbitA * (Math.cos(E) - o.e);
      const planetY = focusY + orbitB * Math.sin(E);
      const radPx = (() => {
        if (realSize && o.rade != null) return Math.max(2, o.rade * EARTH_RADII_IN_AU * pxPerAU);
        if (o.rade == null) return Math.max(4, starRadius * 0.25);
        const ratio = o.rade / (stRad * SOLAR_TO_EARTH_RADII);
        return Math.max(4, Math.min(20, starRadius * Math.sqrt(Math.max(0, ratio)) * 1.2));
      })();
      const visBase = o.isPrimary
        ? baseVisual
        : planetVisual(o.eqt, o.dens, o.rade, null, o.mass, o.eqtComputed === true && o.eqt != null);
      const vis = o.isPrimary ? visual : visBase;
      const dx = focusX - planetX;
      const dy = focusY - planetY;
      const dist = Math.hypot(dx, dy) || 1;
      const litX = 50 + (dx / dist) * 30;
      const litY = 50 + (dy / dist) * 30;
      return { o, ellipseCx, orbitA, orbitB, planetX, planetY, radPx, vis, litX, litY };
    });

    const naturalVB: ViewBox = { x: 0, y: 0, w: targetWidth, h: viewBoxHeight };
    const content = (
      <>
        <defs>
          <radialGradient id={`star-multi-${id}`} cx="38%" cy="38%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="35%" stopColor={star} stopOpacity="1" />
            <stop offset="100%" stopColor={star} stopOpacity="0.9" />
          </radialGradient>
          <radialGradient id={`corona-multi-${id}`} cx="50%" cy="50%">
            <stop offset="0%" stopColor={star} stopOpacity="0.5" />
            <stop offset="35%" stopColor={star} stopOpacity="0.2" />
            <stop offset="100%" stopColor={star} stopOpacity="0" />
          </radialGradient>
          {isBinary && (
            <radialGradient id={`star2-multi-${id}`} cx="38%" cy="38%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.9" />
              <stop offset="35%" stopColor={star2Color} stopOpacity="1" />
              <stop offset="100%" stopColor={star2Color} stopOpacity="0.85" />
            </radialGradient>
          )}
          {drawn.map((d) => (
            <radialGradient key={`pg-${d.o.key}`} id={`planet-multi-${d.o.key}`} cx={`${d.litX}%`} cy={`${d.litY}%`} r="85%">
              <stop offset="0%" stopColor={shadeHex(d.vis.fillColor, 0.18)} />
              <stop offset="40%" stopColor={d.vis.fillColor} />
              <stop offset="100%" stopColor={shadeHex(d.vis.fillColor, -0.62)} />
            </radialGradient>
          ))}
          {hasCompanions && outerCompanions.map((c, i) => (
            <radialGradient
              key={`comp-corona-multi-def-${i}`}
              id={`comp-corona-multi-${id}-${i}`}
              cx="50%" cy="50%"
            >
              <stop offset="0%" stopColor={companionColor(c.component_spectype)} stopOpacity="0.55" />
              <stop offset="45%" stopColor={companionColor(c.component_spectype)} stopOpacity="0.18" />
              <stop offset="100%" stopColor={companionColor(c.component_spectype)} stopOpacity="0" />
            </radialGradient>
          ))}
        </defs>

        {/* Orbits — primary brighter, siblings dimmer.
            Non-scaling stroke so they stay crisp at high zoom. */}
        {drawn.map((d) => (
          <ellipse
            key={`orb-${d.o.key}`}
            cx={d.ellipseCx}
            cy={focusY}
            rx={d.orbitA}
            ry={d.orbitB}
            fill="none"
            stroke={star}
            strokeOpacity={d.o.isPrimary ? 0.45 : 0.18}
            strokeWidth={d.o.isPrimary ? 1.25 : 1}
            strokeDasharray={d.o.isPrimary ? '3,4' : '2,5'}
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {/* Star at the shared focus — single or circumbinary pair */}
        {isBinary ? (
          <>
            <circle cx={focusX} cy={focusY} r={multiCbSep + multiCbStarR * 2.5} fill={`url(#corona-multi-${id})`} />
            <circle cx={multiStar1.x} cy={multiStar1.y} r={multiCbStarR} fill={`url(#star-multi-${id})`}>
              <title>Primary star: {planet.hostname} A</title>
            </circle>
            <circle cx={multiStar2.x} cy={multiStar2.y} r={multiCbStarR * 0.82} fill={`url(#star2-multi-${id})`}>
              <title>Companion star: {planet.hostname} B</title>
            </circle>
          </>
        ) : (
          <>
            <circle cx={focusX} cy={focusY} r={multiStarRadius * 2.6} fill={`url(#corona-multi-${id})`} />
            <circle cx={focusX} cy={focusY} r={multiStarRadius} fill={`url(#star-multi-${id})`}>
              <title>Host star: {planet.hostname} ({planet.st_spectype ?? 'spectral type unknown'})</title>
            </circle>
          </>
        )}

        {/* Planets */}
        {drawn.map((d) => (
          <g key={`pl-${d.o.key}`}>
            {d.o.isPrimary && (
              <circle cx={d.planetX} cy={d.planetY} r={d.radPx + 5} fill="none"
                      stroke="var(--accent, #6cf)" strokeOpacity="0.7" strokeWidth="1"
                      vectorEffect="non-scaling-stroke" />
            )}
            <circle cx={d.planetX} cy={d.planetY} r={d.radPx} fill={`url(#planet-multi-${d.o.key})`}>
              <title>{d.o.name} — {d.vis.description}</title>
            </circle>
            <text
              x={d.planetX}
              y={d.planetY + d.radPx + 13}
              textAnchor="middle"
              fill={d.o.isPrimary ? '#cfd6e4' : '#7d8595'}
              fontSize="10"
              fontFamily="-apple-system, sans-serif"
              opacity={d.o.isPrimary ? 0.95 : 0.7}
            >
              {d.o.name}
            </text>
          </g>
        ))}

        <text x={focusX} y={focusY + (isBinary ? multiCbSep + multiCbStarR + 18 : multiStarRadius + 22)} textAnchor="middle"
              fill="#9099aa" fontSize="11" fontFamily="-apple-system, sans-serif">
          {planet.hostname}{isBinary ? ' AB' : ''}
        </text>

        {/* Wide-binary / triple-star companions — same proportional vs
            fixed-offset placement logic as the embedded card. In this view
            orbits are at true AU scale (pxPerAU), so an inside-orbit
            companion's pixel radius is simply sepAU * pxPerAU. */}
        {hasCompanions && outerCompanions.map((c, i) => {
          const paDeg = c.position_angle_deg;
          const paRad = paDeg != null
            ? (paDeg * Math.PI) / 180
            : (i / Math.max(1, outerCompanions.length)) * 2 * Math.PI;
          const sepAU = c.separation_arcsec != null && distancePc != null
            ? c.separation_arcsec * distancePc
            : null;
          // Same effective-a fallback as the single-orbit view: period-only
          // catalog rows still get proportional placement.
          const planetA = effectiveOrbsmaxAU(planet.pl_orbsmax, planet.pl_orbper);
          const insideOrbit = sepAU != null && planetA != null
            && sepAU < planetA;
          // Same host-disc clearance floor as the single-orbit view.
          const insideOrbitFloorMulti = multiStarRadius + 18;
          const compR = insideOrbit
            ? Math.max(insideOrbitFloorMulti, sepAU! * pxPerAU)
            : multiCompanionR;
          const cx = focusX + compR * Math.sin(paRad);
          const cy = focusY - compR * Math.cos(paRad);
          const color = companionColor(c.component_spectype);
          const kind = companionKind(c.component_spectype);
          const titleSuffix = c.component_spectype ? ` (${c.component_spectype})` : '';
          return (
            <g key={`comp-multi-${c.component_designation}`}>
              <circle cx={cx} cy={cy} r={15} fill={`url(#comp-corona-multi-${id}-${i})`} />
              <circle cx={cx} cy={cy} r={5.5} fill={color} opacity={0.95}>
                <title>{c.component_designation}{titleSuffix} — {kind}{c.inner_binary ? ' (inner-binary partner)' : ''}; {planet.pl_name} {planet.cb_flag === 1 ? 'orbits the close inner binary' : 'orbits the primary only'}{!c.inner_binary && insideOrbit ? ' — companion is inside the orbit' : ''}</title>
              </circle>
              <text x={cx} y={cy + 22} textAnchor="middle" fill="#9099aa"
                    fontSize="10" fontFamily="-apple-system, sans-serif">
                {c.component_designation}
                <tspan fill="#7d8595"> · {kind}</tspan>
              </text>
            </g>
          );
        })}
      </>
    );
    return { naturalVB, content, count: orbiters.length };
  })();

  // Modal SVG: identical content as the inline card (or the multi-system view
  // when siblings have orbits), wrapped with viewBox-driven zoom + drag pan.
  // Hook is always called (rules-of-hooks); it self-disables when !expanded.
  const modalSvgRef = useRef<SVGSVGElement>(null);
  const modalNaturalVB = multiOrbit?.naturalVB ?? singleNaturalVB;
  const modalContent = multiOrbit?.content ?? singleOrbitContent;
  const zoomPan = useSvgZoomPan(modalSvgRef, modalNaturalVB, expanded);
  const modalSvg = (
    <svg
      ref={modalSvgRef}
      viewBox={zoomPan.viewBox}
      width="100%"
      style={{
        display: 'block',
        cursor: zoomPan.isZoomed ? 'grab' : 'default',
        userSelect: 'none',
        touchAction: 'none',
      }}
      role="img"
      aria-label={multiOrbit
        ? `Animated visualization of the ${planet.hostname} system: ${multiOrbit.count} planets, scroll to zoom and drag to pan`
        : `Animated visualization of ${planet.pl_name} orbiting host star ${planet.hostname}`}
      {...zoomPan.handlers}
    >
      {/* Drawn first so it stays behind every body and orbit. */}
      <UfoFlyby viewBox={modalNaturalVB} />
      {modalContent}
    </svg>
  );

  const cardContent = (
    <>
      <div
        className="planet-svg-wrapper"
        onPointerEnter={() => setPaused(true)}
        onPointerLeave={() => setPaused(false)}
      >
        {orbitSvg}
        <button
          type="button"
          className="expand-btn-corner"
          onClick={() => setExpanded(true)}
          title="Expand to a larger view"
          aria-label="Expand to a larger view"
        >
          ⛶
        </button>
      </div>

      <p style={{ margin: '0.75rem 0 0', fontSize: '0.9rem', color: 'var(--fg)', lineHeight: 1.5 }}>
        {visual.description}
      </p>

      <div className="orbit-legend">
        {isBinary && (
          <div className="metric-item">
            <div className="metric-row">
              <span className="metric-label">Circumbinary</span>
              <span className="metric-value" style={{ color: 'var(--tier-b)' }}>orbits 2 stars</span>
            </div>
            <p className="metric-explain">
              {planet.pl_name} orbits both members of a close binary star pair rather than a single star.
              The two stars spin around each other in the center while the planet traces its larger path around both.
            </p>
          </div>
        )}
        <div className="metric-item">
          <div className="metric-row">
            <span className="metric-label">Period</span>
            <span className="metric-value">{period != null ? formatPeriod(period) : 'unknown'}</span>
          </div>
          <p className="metric-explain">how long it takes the planet to complete one orbit around its star</p>
        </div>

        <div className="metric-item">
          <div className="metric-row">
            <span className="metric-label">Distance</span>
            <span className="metric-value">
              {planet.pl_orbsmax != null ? `${planet.pl_orbsmax.toFixed(3)} AU` : 'unknown'}
            </span>
          </div>
          <p className="metric-explain">average distance from the host star (1 AU = Earth–Sun distance, about 93 million miles)</p>
        </div>

        <div className="metric-item">
          <div className="metric-row">
            <span className="metric-label">Eccentricity</span>
            <span className="metric-value">{eccentricity.toFixed(2)} — {describeEccentricity(eccentricity)}</span>
          </div>
          <p className="metric-explain">how stretched the orbit is. 0 = perfect circle, closer to 1 = more extreme ellipse. Highly eccentric orbits make the planet swing close to the star then slingshot far away</p>
        </div>
      </div>

      <p style={{ margin: '0.75rem 0 0', fontSize: '0.75rem', color: 'var(--fg-muted)', lineHeight: 1.5 }}>
        The planet's motion follows <strong>Kepler's laws</strong>: faster near periapsis (closest approach), slower near apoapsis (farthest).
        {' '}Animation pace is logarithmic in real period — a 1-day orbit takes ~6 seconds, a multi-year orbit takes ~25.
        {' '}Expand for zoom, drag-to-pan, and an <em>actual size</em> mode showing true star and planet proportions.
      </p>
    </>
  );

  return (
    <>
      <div className="card">{cardContent}</div>

      {expanded && (
        <div className="planet-card-modal" role="dialog" aria-modal="true" aria-label={`${planet.pl_name} expanded view`}>
          <div className="planet-card-modal-backdrop" onClick={() => setExpanded(false)} />
          <div className={`planet-card-modal-inner${multiOrbit ? ' multi' : ''}`}>
            <button
              type="button"
              className="modal-close-btn"
              onClick={() => setExpanded(false)}
              title="Close (Esc)"
              aria-label="Close"
            >
              ✕
            </button>
            {zoomPan.isZoomed && (
              <div className="modal-zoom-hint" aria-live="polite">
                {zoomPan.zoomLevel.toFixed(1)}× · drag to pan · <button type="button" className="zoom-reset-link" onClick={zoomPan.reset}>reset</button>
              </div>
            )}
            {(canRealSize || multiOrbit) && (
              <button
                type="button"
                className={`real-size-btn${realSize ? ' active' : ''}`}
                onClick={() => setRealSize((v) => !v)}
                title="Toggle actual star and planet sizes at true AU scale"
              >
                {realSize ? '★ actual size ON' : '☆ actual size'}
              </button>
            )}
            {modalSvg}
            <div className="modal-zoom-slider">
              <span>−</span>
              <input
                type="range"
                min={0} max={100}
                value={Math.round((Math.log(zoomPan.zoomLevel) - Math.log(0.33)) / Math.log(20 / 0.33) * 100)}
                onChange={(e) => {
                  const t = Number(e.target.value) / 100;
                  zoomPan.zoomToLevel(Math.exp(t * Math.log(20 / 0.33) + Math.log(0.33)));
                }}
                aria-label="Zoom level"
              />
              <span>+</span>
            </div>
            {multiOrbit && (
              <p style={{ margin: '0.5rem 1rem 0', fontSize: '0.8rem', color: 'var(--fg-muted)', lineHeight: 1.5, textAlign: 'center' }}>
                The full <strong>{planet.hostname}</strong> system, orbits drawn to true scale in AU.
                {' '}<span style={{ color: 'var(--accent, #6cf)' }}>◯</span> marks <strong>{planet.pl_name}</strong>.
                {' '}{realSize
                  ? 'Star and planet sizes are now at true AU scale — planets are genuinely that small.'
                  : 'Inner planets really are this much smaller and closer — scroll-zoom or use the slider to see them clearly.'}
              </p>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function describeEccentricity(e: number): string {
  if (e < 0.05) return 'nearly circular';
  if (e < 0.2) return 'slightly elliptical';
  if (e < 0.5) return 'moderately elliptical';
  if (e < 0.8) return 'highly elliptical';
  return 'extremely elliptical';
}
