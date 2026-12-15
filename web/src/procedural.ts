// Procedural rendering: maps measured exoplanet/star properties to visual style.
// See docs/PROCEDURAL_RENDERING.md for the full mapping rationale.

export type BodyType = 'rocky' | 'icy' | 'gas_giant' | 'uncertain';

// Larger than this (Earth radii) is a giant whatever its density: very
// massive giants (10+ Jupiter masses) are compressed to 10+ g/cm³, which the
// density test alone mistook for rock. Neptune is 3.9, Saturn 9.4.
export const GIANT_MIN_RADIUS_EARTH = 6;

// With no radius or density, a mass above Saturn's (95 Earth masses) can only
// be a giant (directly imaged planets often have only a mass, e.g. 51 Eri b).
export const GIANT_MIN_MASS_EARTH = 95;

export function classifyBody(
  pl_dens: number | null,
  pl_rade: number | null,
  pl_bmasse: number | null = null,
): BodyType {
  if (pl_rade != null && pl_rade >= GIANT_MIN_RADIUS_EARTH) return 'gas_giant';
  if (pl_dens == null && pl_rade == null && pl_bmasse != null && pl_bmasse >= GIANT_MIN_MASS_EARTH) {
    return 'gas_giant';
  }
  if (pl_dens != null) {
    if (pl_dens >= 3.0) return 'rocky';
    if (pl_dens >= 0.5) return 'icy';
    return 'gas_giant';
  }
  if (pl_rade != null) {
    if (pl_rade < 1.6) return 'rocky';
    if (pl_rade > 4.0) return 'gas_giant';
    return 'icy'; // 1.6-4 R_Earth: sub-Neptune size (matches api/scene.py)
  }
  return 'uncertain';
}

// ---------------------------------------------------------------------------
// Color interpolation: temperature → smooth color across body-specific stops.
// Two planets that are e.g. 100K apart now render in slightly different colors,
// addressing the "everything looks like a Jupiter clone" problem caused by
// the previous discrete-bucket approach.
// ---------------------------------------------------------------------------

type ColorStop = { temp: number; color: string };

// Giant planets: colors follow the Sudarsky, Burrows & Hubeny (2000, ApJ
// 538, 885; refined in Sudarsky et al. 2003, ApJ 588, 1121) classes, which
// predict a giant's appearance from its temperature via which condensates
// form clouds:
//   I   (< ~150 K)      ammonia clouds: Jupiter-like cream/tan
//   II  (~150-350 K)    water clouds: bright, near-white
//   III (~350-800 K)    no clouds; Rayleigh scattering + absorption: azure
//   IV  (~900-1500 K)   alkali (Na, K) absorption, no high clouds: very dark
//                       (cf. measured near-zero albedos, e.g. TrES-2 b)
//   V   (> ~1500 K)     silicate/iron clouds high up: brighter again
// Above ~2200 K the planet's own thermal glow takes over (ultra-hot giants).
// Colors are illustrative of each class, not spectra; boundaries blend.
// Class IV is kept just above the page background so the planet stays
// visible against it.
const GAS_GIANT_STOPS: ColorStop[] = [
  { temp: 100,  color: '#d6c29a' }, // I: ammonia clouds, Jupiter-like
  { temp: 150,  color: '#e2d4b2' }, // I/II transition
  { temp: 220,  color: '#f1f0ea' }, // II: water clouds, bright white
  { temp: 330,  color: '#e6edf3' }, // II, thinning
  { temp: 420,  color: '#5f8ad8' }, // III: clear, azure
  { temp: 750,  color: '#4570c4' }, // III, deeper blue
  { temp: 950,  color: '#34437a' }, // IV: alkali absorption, darkening
  { temp: 1400, color: '#2c2f4e' }, // IV: very dark
  { temp: 1650, color: '#6b6474' }, // V: silicate clouds, brighter
  { temp: 2000, color: '#8a6a68' }, // V, warming
  { temp: 2400, color: '#b8563a' }, // ultra-hot: thermal emission
  { temp: 2800, color: '#e4682c' }, // ultra-hot, glowing
];

// Self-luminous giants (young, directly imaged planets with a measured
// effective temperature): above ~500 K their own thermal glow, not reflected
// starlight, sets the color. Follows the L/T brown-dwarf sequence they share
// a temperature range with: dusty L types read deep red; cooler, methane-
// bearing T types are predicted to look magenta, because sodium and
// potassium absorb most of the visible spectrum except red and blue
// (Burrows, Hubbard, Lunine & Liebert 2001, Rev. Mod. Phys. 73, 719).
// Young, low-gravity planets stay cloudy to lower temperatures than old
// field brown dwarfs (the HR 8799 planets are dusty near 1000 K), so the
// L-to-T switch sits near 1000 K here rather than the field ~1300 K.
const SELF_LUMINOUS_MIN_TEFF = 500;
const SELF_LUMINOUS_STOPS: ColorStop[] = [
  { temp: 500,  color: '#4e2a52' }, // late T / Y: very dim magenta
  { temp: 750,  color: '#7a3070' }, // T: magenta
  { temp: 1000, color: '#8e3550' }, // young L/T transition: red-magenta
  { temp: 1400, color: '#a8402e' }, // L: dusty deep red
  { temp: 1900, color: '#c9592a' }, // early L: red-orange
  { temp: 2400, color: '#e07a3a' }, // late M: orange
];

function selfLuminousDescription(lo: number, hi: number = lo): string {
  const measured = Math.round(lo) === Math.round(hi)
    ? `measured ${Math.round(lo)} K`
    : `measured ${Math.round(lo)} to ${Math.round(hi)} K`;
  if (lo >= 1000) return `Glows with its own heat (${measured}): dusty L-type clouds, deep red.`;
  if (hi < 1000) return `Glows with its own heat (${measured}): methane-bearing T-type, predicted magenta.`;
  return `Glows with its own heat (${measured}): between methane-bearing T-type (magenta) and dusty L-type (deep red); bands show both ends.`;
}

const ROCKY_STOPS: ColorStop[] = [
  { temp: 50,   color: '#e6f0f5' }, // frozen, pale ice
  { temp: 150,  color: '#b3c7d2' }, // cold ice + rocky patches
  { temp: 240,  color: '#9bbac4' }, // near water freezing
  { temp: 290,  color: '#6f9c8e' }, // habitable-zone temperate (greenish)
  { temp: 340,  color: '#a8865a' }, // Mars/Venus regime tan
  { temp: 500,  color: '#7a5240' }, // hot rock
  { temp: 800,  color: '#5a3a30' }, // very hot, dark
  { temp: 1100, color: '#8a3818' }, // melting silicates
  { temp: 1400, color: '#c43a14' }, // molten lava-orange
  { temp: 2000, color: '#e85a18' }, // heavily molten
];

// Sub-Neptunes and Neptune-size volatile-rich worlds (the "icy" class at
// 1.6 Earth radii and up), the most common planets known.
//   - Cold (< ~200 K): methane-tinted pale cyan, as Uranus and Neptune are
//     (Irwin et al. 2024, MNRAS 527, 11521: both are similar pale greenish
//     blue).
//   - Warm (~400-900 K): photochemical haze; observed spectra of warm
//     sub-Neptunes are mostly flat (GJ 1214 b: Kreidberg et al. 2014,
//     Nature 505, 69), and haze-laden models reflect little light with a
//     tan-to-brown tint (Morley et al. 2015, ApJ 815, 110).
//   - Hot: darker, then thermal glow.
// Colors are illustrative of each regime, not spectra.
const SUB_NEPTUNE_STOPS: ColorStop[] = [
  { temp: 60,   color: '#a9d3dc' }, // Uranus/Neptune pale cyan
  { temp: 180,  color: '#8ec2d2' }, // cold methane-tinted
  { temp: 320,  color: '#b6c2b4' }, // clouds/haze begin, greyer
  { temp: 450,  color: '#ad9c7c' }, // photochemical haze, tan
  { temp: 700,  color: '#8c7660' }, // thicker haze, brown
  { temp: 1000, color: '#5c5058' }, // hot, dark
  { temp: 1500, color: '#7c4b40' }, // very hot
  { temp: 2000, color: '#b2563a' }, // thermal glow
];

function subNeptuneDescription(t: number): string {
  if (t > 1500) return 'Hot sub-Neptune; glowing with heat.';
  if (t > 900) return 'Hot sub-Neptune; dark, haze largely destroyed.';
  if (t > 380) return 'Warm sub-Neptune; likely shrouded in photochemical haze.';
  if (t > 220) return 'Temperate sub-Neptune; clouds or haze possible.';
  return 'Cold sub-Neptune; methane-tinted like Uranus and Neptune.';
}

const ICY_STOPS: ColorStop[] = [
  { temp: 80,   color: '#a4cad8' }, // cold ice world
  { temp: 200,  color: '#7eb1c7' }, // pale cyan
  { temp: 350,  color: '#a8c6d8' }, // hazy cyan
  { temp: 600,  color: '#b8a878' }, // warming, less blue
  { temp: 900,  color: '#d8a247' }, // sodium-tinted
];

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return '#' + c(r) + c(g) + c(b);
}

function lerpColor(c1: string, c2: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(c1);
  const [r2, g2, b2] = hexToRgb(c2);
  return rgbToHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

/** Blend a color toward white (t > 0) or black (t < 0) by |t| in 0..1. */
export function shadeHex(hex: string, t: number): string {
  return t >= 0 ? lerpColor(hex, '#ffffff', t) : lerpColor(hex, '#000000', -t);
}

function interpolateStops(stops: ColorStop[], temp: number): string {
  if (temp <= stops[0].temp) return stops[0].color;
  if (temp >= stops[stops.length - 1].temp) return stops[stops.length - 1].color;
  for (let i = 0; i < stops.length - 1; i++) {
    if (temp <= stops[i + 1].temp) {
      const span = stops[i + 1].temp - stops[i].temp;
      const t = span > 0 ? (temp - stops[i].temp) / span : 0;
      return lerpColor(stops[i].color, stops[i + 1].color, t);
    }
  }
  return stops[stops.length - 1].color;
}

// Description (the prose under the orbit) is still bucketed — descriptions
// don't gradient, but color does.
// Sudarsky classes (see GAS_GIANT_STOPS).
function gasGiantDescription(pl_eqt: number): string {
  if (pl_eqt > 2200) return 'Ultra-hot giant; glows with its own thermal emission.';
  if (pl_eqt > 1500) return 'Sudarsky class V: high silicate and iron clouds.';
  if (pl_eqt > 900) return 'Sudarsky class IV: sodium and potassium absorb most light; very dark.';
  if (pl_eqt > 350) return 'Sudarsky class III: cloud-free; scattered light gives an azure color.';
  if (pl_eqt > 150) return 'Sudarsky class II: bright water clouds.';
  return 'Sudarsky class I: Jupiter-like ammonia clouds.';
}

function rockyDescription(pl_eqt: number): string {
  if (pl_eqt > 1200) return 'Molten surface; thermal emission visible.';
  if (pl_eqt > 600) return 'Hot rocky surface, possible silicate clouds.';
  if (pl_eqt > 273) return 'Mars/Venus regime; rocky surface visible.';
  if (pl_eqt > 200) return 'Near water freezing; possible ice with rocky patches.';
  return 'Frozen surface, possibly methane/N₂ ice.';
}

function icyDescription(pl_eqt: number): string {
  if (pl_eqt > 700) return 'Sodium/potassium absorption dominates.';
  if (pl_eqt > 300) return 'Hazy cyan atmosphere.';
  if (pl_eqt > 150) return 'Pale blue-cyan ice/water world.';
  return 'Frozen ice world with possible methane tint.';
}

export type PlanetVisual = {
  bodyType: BodyType;
  fillColor: string;
  /** Set when the effective temperature is a published range: the color at
      the top of the range (fillColor is the bottom). Renderers draw the
      planet's bands between the two, so the range is visible and no single
      temperature inside it is implied. */
  rangeColor?: string;
  glow: boolean;
  description: string;
};

/** A temperature as published: one value (lo = hi) or a range. */
export type EffectiveTemp = { lo: number; hi: number };

export function planetVisual(
  pl_eqt: number | null,
  pl_dens: number | null,
  pl_rade: number | null,
  /** Effective temperature in K, used when pl_eqt is null or lower. Intended
      for self-luminous, directly-imaged objects (AB Pic b, β Pic b, HR 8799
      a-e, 51 Eri b, etc.) where the equilibrium-temperature formula doesn't
      apply. A published range is passed as its two ends. Without it the
      whole directly-imaged class renders as a default grey. */
  effectiveTemp: EffectiveTemp | number | null = null,
  pl_bmasse: number | null = null,
  /** True when pl_eqt was computed here (computedEquilibriumTemp), not
      catalogued; the description says so. */
  eqtIsComputed = false,
): PlanetVisual {
  const t = typeof effectiveTemp === 'number' ? { lo: effectiveTemp, hi: effectiveTemp } : effectiveTemp;
  if (t == null || t.lo === t.hi) {
    return planetVisualAt(pl_eqt, pl_dens, pl_rade, t?.lo ?? null, pl_bmasse, eqtIsComputed);
  }
  // A range: color each end with the same rules. The glow is drawn only when
  // the whole range is hot enough for it.
  const low = planetVisualAt(pl_eqt, pl_dens, pl_rade, t.lo, pl_bmasse, eqtIsComputed);
  const high = planetVisualAt(pl_eqt, pl_dens, pl_rade, t.hi, pl_bmasse, eqtIsComputed);
  const selfLuminous = low.description.startsWith('Glows with its own heat');
  const range = `${Math.round(t.lo)} to ${Math.round(t.hi)} K`;
  return {
    ...low,
    rangeColor: high.fillColor !== low.fillColor ? high.fillColor : undefined,
    description: selfLuminous
      ? selfLuminousDescription(t.lo, t.hi)
      : low.description === high.description
        ? `${low.description} (Published range ${range}.)`
        : `Published range ${range}. Low end: ${low.description} High end: ${high.description}`,
  };
}

function planetVisualAt(
  pl_eqt: number | null,
  pl_dens: number | null,
  pl_rade: number | null,
  effectiveTempK: number | null,
  pl_bmasse: number | null,
  eqtIsComputed: boolean,
): PlanetVisual {
  const bodyType = classifyBody(pl_dens, pl_rade, pl_bmasse);
  // A curated effective temperature means a self-luminous planet: above
  // ~500 K its own glow sets the color (SELF_LUMINOUS_STOPS). Cooler than
  // that, the glow isn't visible and reflected light rules, so use whichever
  // of the two temperatures is higher with the usual palettes.
  if (effectiveTempK != null && effectiveTempK >= SELF_LUMINOUS_MIN_TEFF && bodyType === 'gas_giant') {
    return {
      bodyType,
      fillColor: interpolateStops(SELF_LUMINOUS_STOPS, effectiveTempK),
      glow: effectiveTempK >= 1000,
      description: selfLuminousDescription(effectiveTempK),
    };
  }
  const temp = effectiveTempK != null && (pl_eqt == null || effectiveTempK > pl_eqt)
    ? effectiveTempK
    : pl_eqt;

  if (temp == null) {
    return {
      bodyType,
      fillColor: '#888',
      glow: false,
      description: 'Insufficient temperature data to determine atmospheric color.',
    };
  }

  const note = eqtIsComputed && temp === pl_eqt ? ' (Temperature computed from the star and orbit.)' : '';
  if (bodyType === 'rocky') {
    return {
      bodyType,
      fillColor: interpolateStops(ROCKY_STOPS, temp),
      glow: temp > 1200,
      description: rockyDescription(temp) + note,
    };
  }
  if (bodyType === 'icy' && (pl_rade == null || pl_rade >= 1.6)) {
    return {
      bodyType,
      fillColor: interpolateStops(SUB_NEPTUNE_STOPS, temp),
      glow: temp > 1500,
      description: subNeptuneDescription(temp) + note,
    };
  }
  if (bodyType === 'icy') {
    return {
      bodyType,
      fillColor: interpolateStops(ICY_STOPS, temp),
      glow: false,
      description: icyDescription(temp) + note,
    };
  }
  if (bodyType === 'gas_giant') {
    return {
      bodyType,
      fillColor: interpolateStops(GAS_GIANT_STOPS, temp),
      glow: temp > 2200,
      description: gasGiantDescription(temp) + note,
    };
  }
  return {
    bodyType,
    fillColor: '#8a8a8a',
    glow: false,
    description: 'Insufficient data; rendered as data-sparse indicator.',
  };
}

// Median main-sequence radius (in solar radii) for a spectral class. Used
// when a measured radius isn't available, primarily for binary companions
// where the catalog gives us a spectral type but no per-companion radius.
// Brown dwarfs (L/T/Y) are ~Jupiter-sized; white dwarfs (D) are ~Earth-sized.
//
// When spectype is unknown, the optional hostRsun fallback prevents a guessed
// companion from rendering as absurdly large next to a small host. Most
// stellar binary companions in exoplanet host systems are similar in size to
// or smaller than the primary; without that constraint, an unknown-spectype
// companion was defaulting to 0.7 (K-dwarf median) and dwarfing M-dwarf hosts
// like Proxima Cen by a factor of 5.
export function estimateStarRadiusRsun(
  spectype: string | null,
  hostRsun?: number | null,
): number {
  if (!spectype) {
    if (hostRsun != null && hostRsun > 0) {
      return Math.min(0.5, hostRsun);
    }
    return 0.4;  // M-K boundary; conservative for an unknown wide companion
  }
  const letter = spectype.trim().charAt(0).toUpperCase();
  switch (letter) {
    case 'O': return 10;
    case 'B': return 4;
    case 'A': return 1.7;
    case 'F': return 1.3;
    case 'G': return 1.0;
    case 'K': return 0.7;
    case 'M': return 0.3;
    case 'L': case 'T': case 'Y': return 0.1;
    case 'D': return 0.012;   // white dwarf
    default:  return 0.7;
  }
}

// ---------------------------------------------------------------------------
// Star display color, shared by the 3D scene and the planet-page preview so a
// star is the same color everywhere.
//
// Base color: blackbody → sRGB (Tanner Helland's piecewise fit), the same as
// api/scene.py:teff_to_rgb_hex. Unknown Teff falls back to Sun-white.
export function teffToRgbHex(teffK: number | null): string {
  if (teffK == null || teffK <= 0) return '#fff4ea';
  const t = teffK / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return rgbToHex(r, g, b);
}

// Temperature tint on top of the base color. Real blackbody colors at
// 4500-7000 K are nearly white, so spectral class is exaggerated linearly off
// solar (5778 K): cool stars pushed toward red (full by ~3300 K), hot stars
// toward blue (full by ~10000 K). Same math the 3D photosphere has used.
export function tintStarHex(hex: string, teffK: number): string {
  const h = hex.replace('#', '');
  let r = parseInt(h.substring(0, 2), 16);
  let g = parseInt(h.substring(2, 4), 16);
  let b = parseInt(h.substring(4, 6), 16);
  const cool = Math.max(0, Math.min(1, (5778 - teffK) / 2500));
  const hot = Math.max(0, Math.min(1, (teffK - 5778) / 4200));
  g *= 1 - cool * 0.7;
  b *= 1 - cool * 0.85;
  r *= 1 - hot * 0.45;
  g *= 1 - hot * 0.15;
  return rgbToHex(r, g, b);
}

/** Host star color as rendered: blackbody base + temperature tint. */
export function starDisplayColor(teffK: number | null): string {
  return tintStarHex(teffToRgbHex(teffK), teffK ?? 5778);
}

// Companion star color from spectral type. L/T/Y are brown dwarfs, D is a
// white dwarf (both render deep red); OBAFGKM follow hot-blue → cool-red.
export function spectralTypeToColor(spectype: string | null): string {
  if (!spectype) return '#ffe6c0';
  const letter = spectype.trim().charAt(0).toUpperCase();
  switch (letter) {
    case 'O': case 'B': return '#a4c8ff';
    case 'A':           return '#dce6ff';
    case 'F': case 'G': return '#fff7d2';
    case 'K':           return '#ffd49a';
    case 'M':           return '#ff9b6a';
    case 'L': case 'T': case 'Y': case 'D': return '#cf5040';
    default:            return '#ffe6c0';
  }
}

// Circumbinary secondary: the 3D scene blends the primary's color halfway
// toward a generic M-dwarf orange-red.
export function shiftTowardRed(hex: string): string {
  const M_DWARF_REF: [number, number, number] = [255, 130, 70];   // generic deep orange-red
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  const blend = (a: number, target: number) => Math.round(a * 0.5 + target * 0.5);
  const nr = blend(r, M_DWARF_REF[0]);
  const ng = blend(g, M_DWARF_REF[1]);
  const nb = blend(b, M_DWARF_REF[2]);
  return `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`;
}

// Representative Teff for a spectral class, when only the type is known
// (companion stars). Used for the temperature tint, not shown as data.
export function estimateStarTeff(spectype: string | null): number {
  if (!spectype) return 5778;
  const letter = spectype.trim().charAt(0).toUpperCase();
  switch (letter) {
    case 'O': return 35000;
    case 'B': return 18000;
    case 'A': return 8500;
    case 'F': return 6700;
    case 'G': return 5800;
    case 'K': return 4500;
    case 'M': return 3200;
    case 'L': return 1800;
    case 'T': return 1000;
    case 'Y': return 500;
    case 'D': return 20000;   // typical white dwarf
    default:  return 5778;
  }
}

// ---------------------------------------------------------------------------
// Equilibrium temperature from the star and orbit, for planets the catalog
// gives no pl_eqt. Standard zero-albedo, full-redistribution form:
//   T_eq = T_eff · sqrt(R_star / 2a)
// Used for color only and flagged as computed in the planet description.
const RSUN_AU = 0.00465047;
export function computedEquilibriumTemp(
  st_teff: number | null, st_rad: number | null, a_au: number | null,
): number | null {
  if (st_teff == null || st_rad == null || a_au == null || a_au <= 0) return null;
  return st_teff * Math.sqrt((st_rad * RSUN_AU) / (2 * a_au));
}

// Measured reflectance applied to a planet's base color, matching the 3D
// body shader: a measured blue-reflection tint (HD 189733 b) mixes in at 85%,
// and a measured albedo scales brightness against a 0.30 baseline. The flat
// preview keeps a floor (0.3) so the darkest worlds (TrES-2 b) stay visible
// on the card; the 3D view has no floor.
export function measuredBodyColor(
  fill: string, albedo: number | null, reflectionTint: string | null,
): string {
  let c = reflectionTint ? lerpColor(fill, reflectionTint, 0.85) : fill;
  if (albedo != null && albedo > 0) {
    const f = Math.max(0.3, Math.min(1.6, albedo / 0.3));
    const [r, g, b] = hexToRgb(c);
    c = rgbToHex(r * f, g * f, b * f);
  }
  return c;
}
