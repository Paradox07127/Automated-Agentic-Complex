import type { DanceTrim } from '../../../../protocol/ui-bridge/motion.mts';

/** The shortest part: the renderers refuse one under 0.2 s in single precision. */
export const PART_S = 0.21;

/** `part` as it is saved: to the hundredth of a second, and null for the whole of a dance of `total` seconds. */
export function trimmed(part: DanceTrim, total: number): DanceTrim | null {
  const from = Math.round(part.from * 100) / 100, to = Math.min(total, Math.round(part.to * 100) / 100);
  return from <= 0 && to >= total - 0.01 ? null : { from, to };
}
