// The argument of `avatar.controlAction` and `avatar.preview.control`.
import type { PlayControl, StageControl } from '../../../../protocol/ui-bridge/motion.mts';
import { BridgeFailure } from './bridge.ts';
import { isSpeed } from './character.ts';
import { danceViewArg } from './dances.ts';
import { finite, isObject } from './json.ts';

const from0 = (v: unknown): v is number => finite(v) && v >= 0;

export function playControlArg(c: unknown): PlayControl {
  if (isObject(c)) {
    if (c.op === 'pause' || c.op === 'resume') return { op: c.op };
    if (c.op === 'seek' && from0(c.at)) return { op: 'seek', at: c.at };
    if (c.op === 'rate' && isSpeed(c.rate)) return { op: 'rate', rate: c.rate };
    if (c.op === 'shift' && finite(c.by) && Math.abs(c.by) <= 3600) return { op: 'shift', by: c.by };
    if (c.op === 'loop' && c.part === null) return { op: 'loop', part: null };
    if (c.op === 'loop' && Array.isArray(c.part) && c.part.length === 2 && c.part.every(from0) && c.part[0] < c.part[1]) {
      return { op: 'loop', part: [c.part[0], c.part[1]] };
    }
  }
  throw new BridgeFailure('invalid_args', "{op: 'pause' | 'resume'} | {op: 'seek', at} | {op: 'rate', rate: 0.25–2} | {op: 'loop', part: [from, to] | null} | {op: 'shift', by: ±3600}");
}

export function stageControlArg(c: unknown): StageControl {
  if (isObject(c)) {
    if (c.op === 'camera' && typeof c.on === 'boolean') return { op: 'camera', on: c.on };
    if (c.op === 'view') return { op: 'view', view: danceViewArg(c.view) };
  }
  return playControlArg(c);
}
