// Times in the motion editor: a trigger's draw times and a chain's running time.
import i18next from '../../../i18n';
import type { GraphSeg } from './graph';

const r1 = (x: number) => String(Math.round(x * 10) / 10);
const sec = (n: string) => i18next.t('motions:shared.sec', { n });
const min = (n: string) => i18next.t('motions:shared.min', { n });

/** 20–40 秒, 40–90 秒, 2–4 分钟, 50 秒–2.5 分钟. */
export function rangeText([a, b]: [number, number]): string {
  if (b < 120) return sec(a === b ? r1(a) : `${r1(a)}–${r1(b)}`);
  if (a >= 60) return min(a === b ? r1(a / 60) : `${r1(a / 60)}–${r1(b / 60)}`);
  return `${a === 0 ? '0' : sec(r1(a))}–${min(r1(b / 60))}`;
}

/** How long a segment plays: a held loop its hold (the middle of its range), else its length. */
export function segTime(seg: GraphSeg): number {
  const r = seg.hold_range_s;
  if (seg.loop && r) return (r[0] + r[1]) / 2;
  return seg.length_s ?? 0;
}

export const secText = (s: number) => sec(r1(s));
