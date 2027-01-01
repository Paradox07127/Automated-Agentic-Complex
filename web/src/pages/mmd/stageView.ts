import { DANCE_FOV, type DanceShot, type DanceView } from '../../../../protocol/ui-bridge/dances.mts';
import type { Camera } from '../character/useInspect';

/** The sides the stage is turned to, in degrees about her and up. */
export const SIDES = { front: [0, 0], side: [90, 0], back: [180, 0], top: [0, 80] } as const;
export type Side = keyof typeof SIDES;

/** −180…180. */
const round = (turn: number) => turn - 360 * Math.round(turn / 360);

/** What the page's keys and panel say of the stage's camera. */
export interface StageSeen {
  /** Null through the dance's own camera. */
  shot: DanceShot | null;
  side: Side | null;
  fov: number;
  /** Away from where the dance is first seen. */
  moved: boolean;
}

export const seenOf = (c: Camera, own: boolean, moved: boolean): StageSeen => ({
  shot: own && !c.free ? null : c.shot ?? 'full',
  side: own && !c.free ? null : ((Object.keys(SIDES) as Side[]).find((s) => round(c.turn - SIDES[s][0]) === 0 && c.tilt === SIDES[s][1]) ?? null),
  fov: c.fov ?? DANCE_FOV.rest,
  moved,
});

/** Where the camera that goes with her starts, without a place kept for the dance or from it. */
export const restOf = (view: DanceView | undefined): Camera => ({ turn: 0, tilt: 0, zoom: 1, pan: [0, 0], shot: 'full', fov: DANCE_FOV.rest, ...view, free: true });

/** `aspect`: of the stage now. */
export const viewOf = (c: Camera, aspect: number): DanceView =>
  ({ shot: c.shot ?? 'full', fov: c.fov ?? DANCE_FOV.rest, turn: round(c.turn), tilt: c.tilt, zoom: c.zoom, pan: [...c.pan], aspect: c.aspect ?? aspect });
