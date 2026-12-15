import { useEffect, useState } from 'react';

export type UnitsMode = 'metric' | 'imperial';

const STORAGE_KEY = 'exoplanet:units-mode';

const KM_PER_EARTH_RADIUS = 6371;
const MI_PER_EARTH_RADIUS = 3958.756;
const KG_PER_EARTH_MASS = 5.972e24;
const LB_PER_EARTH_MASS = 1.31668e25;

const SUPERSCRIPT: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
  '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '-': '⁻',
};

function superscript(n: number): string {
  return String(n).split('').map((c) => SUPERSCRIPT[c] ?? c).join('');
}

function compact(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e6 || abs < 1e-2) {
    let exp = Math.floor(Math.log10(abs));
    let mantissa = n / Math.pow(10, exp);
    // Renormalize when rounding pushes the mantissa to ±10.00 (e.g. 9.999e6
    // would otherwise display as "10.00 × 10⁶" instead of "1.00 × 10⁷").
    let mantissaStr = mantissa.toFixed(2);
    if (mantissaStr === '10.00' || mantissaStr === '-10.00') {
      exp += 1;
      mantissa = n / Math.pow(10, exp);
      mantissaStr = mantissa.toFixed(2);
    }
    return `${mantissaStr} × 10${superscript(exp)}`;
  }
  if (abs >= 1000) return Math.round(n).toLocaleString();
  // Avoid toPrecision(3) here: it emits exponential form for values that
  // round up to 1000 (e.g. 999.9 → "1.00e+3").
  if (abs >= 100) return Math.round(n).toString();
  if (abs >= 10) return n.toFixed(1);
  if (abs >= 1) return n.toFixed(2);
  return n.toFixed(3);
}

export function useUnitsMode(): [UnitsMode, (m: UnitsMode) => void] {
  const [mode, setMode] = useState<UnitsMode>(() => {
    if (typeof window === 'undefined') return 'metric';
    try {
      return window.localStorage.getItem(STORAGE_KEY) === 'imperial' ? 'imperial' : 'metric';
    } catch {
      // Some legacy browser modes throw on `getItem` (older Safari private
      // browsing). Don't crash first render; default to metric.
      return 'metric';
    }
  });
  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, mode); } catch { /* private mode */ }
  }, [mode]);
  return [mode, setMode];
}

export type Formatted = { value: string; unit: string; secondary?: string };

// Public formatters reject null AND non-finite inputs (NaN, ±Infinity) so
// bad upstream data renders as a skipped row instead of silently showing
// "0 kg" or "NaN °C". `compact()`'s legacy "0" return for non-finite values
// is then unreachable from these callers.
export function formatRadius(rade: number | null, mode: UnitsMode): Formatted | null {
  if (rade == null || !Number.isFinite(rade)) return null;
  if (mode === 'imperial') return { value: compact(rade * MI_PER_EARTH_RADIUS), unit: 'mi' };
  return { value: compact(rade * KM_PER_EARTH_RADIUS), unit: 'km' };
}

export function formatMass(bmasse: number | null, mode: UnitsMode): Formatted | null {
  if (bmasse == null || !Number.isFinite(bmasse)) return null;
  if (mode === 'imperial') return { value: compact(bmasse * LB_PER_EARTH_MASS), unit: 'lb' };
  return { value: compact(bmasse * KG_PER_EARTH_MASS), unit: 'kg' };
}

// Kelvin stays primary as the scientific standard; the parenthetical swaps
// between °C (metric) and °F (imperial).
export function formatTemperature(kelvin: number | null, mode: UnitsMode): Formatted | null {
  if (kelvin == null || !Number.isFinite(kelvin)) return null;
  const c = kelvin - 273.15;
  const secondary = mode === 'imperial'
    ? `(${Math.round(c * 9 / 5 + 32)} °F)`
    : `(${Math.round(c)} °C)`;
  return { value: String(Math.round(kelvin)), unit: 'K', secondary };
}

// A published range, shown as its two ends, e.g. "1575 to 1650 K".
export function formatTemperatureRange(lo: number | null, hi: number | null, mode: UnitsMode): Formatted | null {
  if (lo == null || hi == null || !Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const conv = (k: number) => mode === 'imperial' ? Math.round((k - 273.15) * 9 / 5 + 32) : Math.round(k - 273.15);
  const secondary = `(${conv(lo)} to ${conv(hi)} ${mode === 'imperial' ? '°F' : '°C'})`;
  return { value: `${Math.round(lo)} to ${Math.round(hi)}`, unit: 'K', secondary };
}

// Picks the most readable unit for a duration given in hours. Caller renders
// `{value} {unit}`. Abbreviated units (h / d / yr / kyr / Myr) sidestep
// English plural rules so a duration of exactly 1 doesn't read "1.0 hours";
// also cleaner for future i18n since the strings carry no grammar.
//
// Each tier checks both the raw value AND the rounded display value, so
// boundary cases don't render the next tier's threshold inside the current
// tier (e.g. 47.95 h would have rendered "48.0 h" instead of "2.0 d";
// 999,950 yr would have rendered "1000.0 kyr" instead of "1.00 Myr").
export function humanizeHours(hours: number | null): Formatted | null {
  if (hours == null || !Number.isFinite(hours) || hours < 0) return null;
  const days = hours / 24;
  const years = days / 365.25;
  if (hours < 48 && Number(hours.toFixed(1)) < 48) {
    return { value: hours.toFixed(1), unit: 'h' };
  }
  if (days < 365 && Number(days.toFixed(1)) < 365) {
    return { value: days.toFixed(1), unit: 'd' };
  }
  if (years < 100 && Number(years.toFixed(1)) < 100) {
    return { value: years.toFixed(1), unit: 'yr' };
  }
  if (years < 10000 && Math.round(years) < 10000) {
    return { value: Math.round(years).toLocaleString(), unit: 'yr' };
  }
  if (years < 1e6 && Number((years / 1000).toFixed(1)) < 1000) {
    return { value: (years / 1000).toFixed(1), unit: 'kyr' };
  }
  return { value: (years / 1e6).toFixed(2), unit: 'Myr' };
}
