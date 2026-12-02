import { useEffect, useRef, useState } from 'react';
import type { ViewBox } from '../lib/useSvgZoomPan';

// A tiny, rare easter egg for the retro themes. In the expanded orbit view,
// once in a while a little pixel saucer drifts across the background sky.
// Catch it (click/tap) and it says so.
//
// Deliberately constrained so it never reads as data:
// - only in the retro themes (never the default theme, so research
//   screenshots never contain it);
// - drawn first in the SVG, behind every star, planet, and orbit;
// - rare (a fraction of openings) and late (only after the view has been
//   open a while), once per opening;
// - aria-hidden, and skipped entirely under prefers-reduced-motion.

const CHANCE = 1 / 3;
const MIN_DELAY_MS = 20_000;
const MAX_DELAY_MS = 40_000;
const STEP_MS = 110;      // choppy, sprite-like motion
const STEPS = 64;         // ~7 s to cross
const MESSAGE_MS = 3500;

// 9×4 sprite: dome, hull, rim, and running lights (L, which blink).
const SPRITE = [
  '...XXX...',
  '.XXXXXXX.',
  'XXXXXXXXX',
  '.L.L.L.L.',
];

type Flight = { y: number; dir: 1 | -1 };

export default function UfoFlyby({ viewBox }: { viewBox: ViewBox }) {
  const [flight, setFlight] = useState<Flight | null>(null);
  const [step, setStep] = useState(0);
  const [caught, setCaught] = useState<{ x: number; y: number } | null>(null);
  const vb = useRef(viewBox);
  vb.current = viewBox;

  // Decide once per opening whether (and when) it shows up.
  useEffect(() => {
    const theme = document.documentElement.dataset.theme;
    if (!theme) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    if (Math.random() >= CHANCE) return;
    const delay = MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS);
    const timer = window.setTimeout(() => {
      const v = vb.current;
      setFlight({
        y: v.y + v.h * (0.15 + Math.random() * 0.25), // upper sky
        dir: Math.random() < 0.5 ? 1 : -1,
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, []);

  // Step across, then leave.
  useEffect(() => {
    if (!flight || caught) return;
    const timer = window.setInterval(() => {
      setStep((s) => {
        if (s >= STEPS) {
          window.clearInterval(timer);
          setFlight(null);
          return s;
        }
        return s + 1;
      });
    }, STEP_MS);
    return () => window.clearInterval(timer);
  }, [flight, caught]);

  useEffect(() => {
    if (!caught) return;
    const timer = window.setTimeout(() => { setCaught(null); setFlight(null); }, MESSAGE_MS);
    return () => window.clearTimeout(timer);
  }, [caught]);

  if (!flight && !caught) return null;

  const v = viewBox;
  const px = v.w / 220;                 // sprite pixel size in viewBox units
  const spriteW = SPRITE[0].length * px;
  const t = step / STEPS;
  const startX = flight?.dir === -1 ? v.x + v.w + spriteW : v.x - spriteW;
  const endX = flight?.dir === -1 ? v.x - spriteW : v.x + v.w + spriteW;
  const x = caught ? caught.x : startX + (endX - startX) * t;
  const y = caught ? caught.y : flight!.y;
  const lightsOn = step % 4 < 2;

  return (
    <g aria-hidden="true">
      {!caught && (
        <g
          style={{ cursor: 'crosshair' }}
          onPointerDown={(e) => {
            // Stop the zoom/pan drag from claiming this pointer.
            e.stopPropagation();
            setCaught({ x, y });
          }}
        >
          {/* Generous invisible hit area: the sprite is tiny. */}
          <rect x={x - px * 3} y={y - px * 3} width={spriteW + px * 6} height={px * 10} fill="transparent" />
          {SPRITE.flatMap((row, r) =>
            [...row].map((ch, c) => {
              if (ch === '.') return null;
              if (ch === 'L' && !lightsOn) return null;
              return (
                <rect
                  key={`${r}-${c}`}
                  x={x + c * px}
                  y={y + r * px}
                  width={px}
                  height={px}
                  style={{ fill: ch === 'L' ? 'var(--accent)' : 'var(--fg)', opacity: 0.6 }}
                />
              );
            }),
          )}
        </g>
      )}
      {caught && (
        <text
          x={x + spriteW / 2}
          y={y}
          textAnchor="middle"
          style={{ fill: 'var(--fg)', fontSize: px * 7, fontFamily: 'inherit', opacity: 0.9 }}
        >
          I want to believe
        </text>
      )}
    </g>
  );
}
