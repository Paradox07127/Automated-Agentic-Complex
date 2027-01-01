// `avatar.motionOverrides.*`, `avatar.playChain` and `avatar.preview.sequence` types, re-exported by protocol.ts.
import type { DanceShot } from '../../../protocol/ui-bridge/dances.mts';
import type { ModSettingsOps } from './modSettings';
import type { MotionChainOps } from './motionChain';

/** One clip of a pool and its relative weight, above 0 up to 100000. */
export interface MotionPoolEntry {
  clip: string;
  weight: number;
}

/**
 * The current character's whole override set as agentd keeps it. Keys are 1–128 bytes.
 * `pools`: event key (may end in `@posture`), idle tier `idle.t<N>`, `mood.<name>`, `intent.<name>` or `talk.<feeling>` →
 * the whole pool, ≤64 pools of ≤64 distinct clips, none taking nothing. `blend_in`: clip → seconds 0–2, ≤512. `{}` leaves that kind to the pack.
 */
export interface MotionOverrides {
  pools: Record<string, MotionPoolEntry[]>;
  blend_in: Record<string, number>;
}

/** An entry the avatar did not take, and why. */
export type MotionOverrideAdjusted =
  | { kind: 'pool'; key: string; reason: 'unknown_pool' }
  | { kind: 'pool'; key: string; clip: string; reason: 'unknown_clip' | 'excluded_family' | 'no_return' | 'stance_mismatch' }
  | { kind: 'blend_in'; key: string; reason: 'unknown_clip' | 'game_clip' };

/** `avatar.motionOverrides.set`: every entry not taken, one row for each clip. */
interface MotionOverridesReply {
  adjusted: MotionOverrideAdjusted[];
}

/** `avatar.preview.sequence`: 1–32 clips played in order in the live preview, `blend_s` one shorter, each 0–2 s. */
export interface PreviewSequence {
  clips: string[];
  blend_s: number[];
}

/**
 * `avatar.preview.view`, the live preview's inspection camera (C3 预览 XPC `view`): `turn` degrees on her yaw, `tilt` degrees on her
 * pitch (±80), `zoom` the share 0.1–2 of the fitted frame shown, `pan` the shown centre's offset from the fit's in fitted-frame sizes
 * (y down), and `frame` where the fit sits in the placed rect as x, y, w, h shares of it (y down). `silhouette` is the share 0–1 of its
 * opacity her side view on the 3D stage is drawn at, 0 without one. Zoom, tilt and silhouette are clamped.
 */
export interface PreviewView {
  turn: number;
  tilt?: number;
  zoom: number;
  pan?: [number, number];
  frame?: [number, number, number, number];
  silhouette?: number;
  /** Through the camera that follows her, not the one the dance has. */
  free?: boolean;
  /** On a dance's stage, through that camera: how much of her it shows, its vertical FOV in degrees, and the picture `zoom` and `pan` were made in. */
  shot?: DanceShot;
  fov?: number;
  aspect?: number;
}

/** A stage preview's playhead: `t` seconds of `duration` into her clip. */
/** `action`: the dance the stage load plays; `stageError`: why what stands behind her does not show. */
export interface PreviewPosition { t: number; duration: number; playing: boolean; action: string; stageError?: string }

/** The motion settings' `avatar` ops; main surface only. */
export interface MotionAvatarOps {
  motionOverrides: {
    /** `character`'s stored set; all `{}` when there is none. `character_changed` when another character is current, as set and playChain. */
    get(character: string): Promise<MotionOverrides>;
    /** Keeps the whole set, made on the package `packageKey` names, as the user's and plays by it at once; `stale` once another is installed. */
    set(character: string, packageKey: string, o: MotionOverrides): Promise<MotionOverridesReply>;
  };
  /** Plays the chain that starts at `start` once on the desktop; resolves once she has started it. */
  playChain(character: string, start: string): Promise<void>;
  /** Changes of what her clips lead on to. */
  motionChain: MotionChainOps;
  /** The current appearance's mod switches. */
  modSettings: ModSettingsOps;
  preview: {
    /**
     * Plays the clips once each in the drawn live preview, then her idle; true once its first frame is drawn, false where the
     * shell has no live preview. Rejects with `unavailable` when no live preview is placed, and `invalid_args` outside the limits.
     */
    sequence(s: PreviewSequence): Promise<boolean>;
  };
}
