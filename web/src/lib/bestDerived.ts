// Picking one value per planet + quantity from planet_derived_measurements.
// Shared by the 3D scene and the planet page so both show the same value.
import type { DerivedMeasurementRow } from '../api';

export function bestDerived(
  derived: DerivedMeasurementRow[], plName: string, quantity: string,
): DerivedMeasurementRow | undefined {
  // Selection priority:
  //   1. provenance = 'curated' beats everything else (curated deep dives win
  //      over catalog bulk-promotes for the same planet+quantity).
  //   2. Within the same provenance class, prefer the bibcode that sorts
  //      lexicographically LAST. NASA EA bibcodes start with the publication
  //      year (e.g. 2021PNAS..., 2014Natur...), so this picks the most recent
  //      paper. More importantly it gives a stable, deterministic choice
  //      independent of DB row order / array order: without a tie-breaker,
  //      two same-provenance rows would resolve to whichever came first in
  //      the scene payload, which is undefined.
  let best: DerivedMeasurementRow | undefined;
  for (const d of derived) {
    if (d.pl_name !== plName || d.value == null || d.quantity !== quantity) continue;
    if (!best) { best = d; continue; }
    const dCurated = d.provenance === 'curated';
    const bestCurated = best.provenance === 'curated';
    if (dCurated && !bestCurated) { best = d; continue; }
    if (!dCurated && bestCurated) continue;
    // Same provenance class: most-recent bibcode wins (stable tie-breaker).
    if ((d.bibcode ?? '') > (best.bibcode ?? '')) best = d;
  }
  return best;
}

// Measured effective temperature (K) of a self-luminous planet (young,
// directly imaged giants), when curated. Used for color in place of the
// equilibrium temperature, which ignores the planet's own heat.
export function focalEffectiveTeff(
  derived: DerivedMeasurementRow[], plName: string,
): number | null {
  const row = bestDerived(derived, plName, 'effective_temperature');
  if (!row || row.value == null || row.unit !== 'K') return null;
  return row.value;
}

// Curated reflective albedo for the focal planet. Modulates the planet body's
// reflected-light brightness in the renderer's "reflective" lighting mode
// (the phase-curve / thermal-emission path is left alone — those planets are
// emission-dominated and albedo doesn't drive their visible appearance).
// Reference albedo of 0.30 is treated as the baseline (factor = 1.0); higher
// values brighten reflection, lower values darken it. Prefer geometric_albedo
// when present; fall back to bond_albedo.
//
// HD 189733 b carries a wavelength-dependent albedo (high in the blue,
// suppressed beyond ~450 nm by sodium absorption). The curator note flags
// this and the helper returns a non-null `reflectionTint` so the renderer
// can tint reflected starlight blue — the famous "deep cobalt" visual.
export type FocalAlbedo = {
  value: number;                  // 0-1 fraction
  kind: 'geometric' | 'bond';
  uncHi: number | null;
  uncLo: number | null;
  isUpperLimit: boolean;          // true when stored value is a non-detection bound
  model: string | null;
  bibcode: string | null;
  curatorNote: string | null;
  provenance: string;
  reflectionTint: string | null;  // hex color for blue-leaning reflection (HD 189733 b)
};

export function focalAlbedo(
  derived: DerivedMeasurementRow[], plName: string,
): FocalAlbedo | null {
  // Geometric is the direct measurement of dayside reflectivity, so prefer
  // it when both are available. Bond is what's reported for Kepler-10 b and
  // a few others.
  const geom = bestDerived(derived, plName, 'geometric_albedo');
  const bond = bestDerived(derived, plName, 'bond_albedo');
  const row = geom ?? bond;
  if (!row?.value || row.value < 0) return null;
  const kind: 'geometric' | 'bond' = geom != null ? 'geometric' : 'bond';
  const note = (row.curator_note ?? '').toLowerCase();
  const model = (row.model ?? '').toLowerCase();
  // Wavelength-dependent / blue-tinted reflection (HD 189733 b). The
  // curator note explicitly describes the deep-blue visual; we encode
  // that as a reflection color the shader can mix into the body color.
  const reflectionTint = (note.includes('blue') && note.includes('tint'))
    || note.includes('deep-blue')
    || note.includes('cobalt')
    ? '#1a55c8' : null;
  return {
    value: row.value,
    kind,
    uncHi: row.unc_hi,
    uncLo: row.unc_lo,
    isUpperLimit: model.includes('upper limit'),
    model: row.model,
    bibcode: row.bibcode,
    curatorNote: row.curator_note,
    provenance: row.provenance,
    reflectionTint,
  };
}

// Compute an atmospheric tint color from detected molecule list. Defensible
// per-molecule colors based on what each absorbs/reflects in the visible
// spectrum. Only applies when the API returned curated molecule detections
// for this planet (~30 planets currently).
export function atmosphereTintFromMolecules(
  molecules: { molecule: string; detection: string }[] | undefined,
): string | undefined {
  if (!molecules || molecules.length === 0) return undefined;
  const detected = molecules
    .filter((m) => m.detection === 'detected')
    .map((m) => m.molecule.toUpperCase());
  if (detected.length === 0) return undefined;
  // Priority: methane gives the strongest visible tint (Neptune-blue), then
  // water (pale blue-cyan), then CO2 (tan), then sodium/potassium (yellow).
  if (detected.includes('CH4')) return '#5b8aa8';
  if (detected.includes('H2O')) return '#a8c4d8';
  if (detected.includes('CO2')) return '#c8a878';
  if (detected.some((m) => m === 'NA' || m === 'K')) return '#d8c468';
  return undefined;
}
