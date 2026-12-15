// The one displayed value per planet + quantity. Shared by the 3D scene and
// the planet page so both show the same value.
//
// The choice is made in the database (planet_measurements_resolved, migration
// 132): curated beats archive, withheld archive values are never shown, and
// within a source the bibcode that sorts last wins. The API marks that row
// `shown`; this only looks it up.
import type { DerivedMeasurementRow } from '../api';
import type { EffectiveTemp } from '../procedural';

/** The displayed row, whether a single value or a published range. */
export function shownDerived(
  derived: DerivedMeasurementRow[], plName: string, quantity: string,
): DerivedMeasurementRow | undefined {
  return derived.find((d) => d.shown && d.pl_name === plName && d.quantity === quantity);
}

/** The displayed row when it is a single value. Callers that only handle a
 *  value get nothing for a range, rather than a number the paper never gave. */
export function bestDerived(
  derived: DerivedMeasurementRow[], plName: string, quantity: string,
): DerivedMeasurementRow | undefined {
  const row = shownDerived(derived, plName, quantity);
  return row?.value != null ? row : undefined;
}

/** Review label for a displayed row, or null when there is nothing to say.
 *  Only reviewed archive values are labelled; unlabelled archive values are
 *  as the archive publishes them (stated once per page). */
export function reviewLabel(row: Pick<DerivedMeasurementRow, 'status' | 'model' | 'primary_bibcode'>): string | null {
  switch (row.status) {
    case 'archive_checked':
      return row.model ? `Checked against the paper (${row.model})` : 'Checked against the paper';
    case 'archive_quoted':
      return row.primary_bibcode
        ? `Quoted from ${row.primary_bibcode}; not yet checked against it`
        : 'Quoted from an earlier paper; not yet checked against it';
    default:
      return null;
  }
}

/** Why an archive value is not shown, for a withheld row. */
export function withheldNote(row: Pick<DerivedMeasurementRow, 'value' | 'unit' | 'verdict' | 'review_note'>): string {
  const listed = row.value != null ? `The NASA Exoplanet Archive lists ${row.value}${row.unit ? ` ${row.unit}` : ''}` : 'The NASA Exoplanet Archive lists a value';
  const why = row.review_note
    ?? (row.verdict === 'not_measured'
      ? 'it was assumed by its cited paper, not measured'
      : 'that number does not appear in its cited paper');
  return `${listed}, not shown: ${why}.`;
}

// Measured effective temperature (K) of a self-luminous planet (young,
// directly imaged giants), when curated. Used for color in place of the
// equilibrium temperature, which ignores the planet's own heat.
// A published range comes back as its two ends, never a midpoint.
export function focalEffectiveTeff(
  derived: DerivedMeasurementRow[], plName: string,
): EffectiveTemp | null {
  const row = shownDerived(derived, plName, 'effective_temperature');
  if (!row || row.unit !== 'K') return null;
  if (row.value != null) return { lo: row.value, hi: row.value };
  if (row.value_min != null && row.value_max != null) return { lo: row.value_min, hi: row.value_max };
  return null;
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
