// Fixture day for the chart demos (prototype pages/desktop.js V3D): 2026-10-29, now 14:32.
export const at = (h: number, m: number, s = 0) => new Date(2026, 9, 29, h, m, s).getTime();
export const NOW = at(14, 32);
export const DAY0 = NOW - 86_400_000;

let seed = 7;
const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const half = Array.from({ length: 49 }, (_, i) => DAY0 + i * 1_800_000);
const hr = (t: number) => new Date(t).getHours() + new Date(t).getMinutes() / 60;

export const ENERGY: Array<[number, number | null]> = half.map((t) => [t, +clamp(0.5 + 0.32 * Math.sin(((hr(t) - 10) / 12) * Math.PI) + (rnd() - 0.5) * 0.08, 0, 1).toFixed(2)]);
export const MOOD: Array<[number, number | null]> = half.map((t, i) => [t, i >= 18 && i <= 21 ? null : +clamp(0.12 + 0.3 * Math.sin(i / 6) + (rnd() - 0.5) * 0.12, -1, 1).toFixed(2)]);
