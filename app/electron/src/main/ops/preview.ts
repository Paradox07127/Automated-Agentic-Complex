// `avatar.preview.*`: the character page's live preview. Without a preview host (Windows for now) they are
// `not_implemented`, after the argument checks.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { isObject } from '../../common/json.ts';
import type { EventSource } from '../../common/page.ts';
import type { GeneratedFiles, PreviewRoomState, RoomWant } from '../preview/controller.ts';
import type { CameraView, StageControl, StationRequest } from '../preview/session.ts';
import type { Ops, OpsContext } from './context.ts';
import { watch } from './events.ts';

/** A rect of the page's viewport in CSS px. */
export interface PreviewRect { x: number; y: number; w: number; h: number }

export interface PreviewHost {
  /** Viewport rect, optional action id, whether the action loops, a selection revision that can replay the same action, and
   *  whether the action plays as the stage (its camera and music, standing at 0 s until resumed); `room` draws her in the selected
   *  room scene, opening at its station and camera. */
  show(rect: PreviewRect, action: string | null, loop: boolean, revision: number, stage?: boolean, room?: RoomWant | null): Promise<boolean>;
  /** Preview `station` over the drawn room preview; absent where the host draws no room. */
  station?(r: StationRequest): Promise<void>;
  /** `avatar.preview.room`: the selected room scene, its stations and where the preview shows her; absent as `station`. */
  roomState?(): PreviewRoomState;
  hide(): void;
  /** Preview `sequence`: clips and the blend seconds between them; resolves once its first frame is drawn. */
  sequence(clips: string[], blendSeconds: number[]): Promise<void>;
  /** `avatar.preview.onProgress`: `{fraction}` while a load builds anew, null once none does. */
  readonly progress: EventSource;
  /** Preview `view`, its zoom and tilt clamped and its defaults filled in. */
  view(v: CameraView): void;
  /** Preview `pause`, `resume` or `seek` of the stage load; nothing without one. */
  control(c: StageControl): void;
  /** `avatar.preview.onPosition`: `{t, duration, playing}` of the stage load on screen, null once there is none. */
  readonly position: EventSource;
  /** Holds emotion pose `id` (`character.expressions`; null: none) on her face over the last show; false before one. */
  facial(id: string | null): Promise<boolean>;
  /** Plays the generated clip `fetch` writes in place of the last show's action; false without one, or when the character or the
   *  shown action changed while it fetched. */
  playGenerated(fetch: () => Promise<GeneratedFiles>): Promise<boolean>;
  /** A package was published: the next show reads its library anew. */
  packagesChanged(): void;
}

/** agentd's id of a generated (`GET /motions/<id>/meta|keys`) or mocap (`GET /mocap/clips/<id>/meta|keys`) clip. */
const GENERATED_ID = /^(?:gm|mc)-[0-9a-f]{16}$/;

/** Where the app instance of `supportDir` keeps the generated clip it plays last, in a folder of its id. */
export function generatedClipDir(supportDir: string): string {
  return join(tmpdir(), 'agentic-complex-generated', createHash('sha256').update(supportDir).digest('hex').slice(0, 16));
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const bytes = (s: string) => new TextEncoder().encode(s).length;
const numbers = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(finite);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** A frame of the output: x, y, w, h shares with w, h > 0, inside 0–1. */
const inside = ([x, y, w, h]: number[]) => x! >= 0 && y! >= 0 && w! > 0 && h! > 0 && x! + w! <= 1 && y! + h! <= 1;
const id = (v: unknown): v is string => typeof v === 'string' && v !== '' && bytes(v) <= 64;
/** An object whose `station` and `camera` are ids when present. */
const stationIds = (v: Record<string, unknown>) => (v.station === undefined || id(v.station)) && (v.camera === undefined || id(v.camera));

export function previewOps(ctx: OpsContext): Ops {
  const host = (op: string): PreviewHost => {
    if (!ctx.preview) throw new BridgeFailure('not_implemented', op);
    return ctx.preview;
  };
  return {
    'avatar.preview.show': ([r]) => {
      const preview = host('avatar.preview.show');
      if (!isObject(r) || ![r.x, r.y, r.w, r.h].every(finite) || !((r.w as number) > 0 && (r.h as number) > 0)
        || !(r.action === undefined || r.action === null || (typeof r.action === 'string' && r.action !== ''))
        || !(r.loop === undefined || r.loop === null || typeof r.loop === 'boolean')
        || !(r.request === undefined || (typeof r.request === 'number' && Number.isSafeInteger(r.request) && r.request >= 0))
        || !(r.stage === undefined || r.stage === null || r.stage === false || (r.stage === true && typeof r.action === 'string'))
        || !(r.room === undefined || r.room === null || (isObject(r.room) && stationIds(r.room)))) {
        throw new BridgeFailure('invalid_args', '{x, y, w, h, action?, loop?, request?, stage?: with an action, room?: {station?, camera?}}');
      }
      const room = isObject(r.room) ? { ...(id(r.room.station) && { station: r.room.station }), ...(id(r.room.camera) && { camera: r.room.camera }) } : null;
      return preview.show({ x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number },
        typeof r.action === 'string' ? r.action : null, r.loop === true, typeof r.request === 'number' ? r.request : 0, r.stage === true, room);
    },
    'avatar.preview.hide': () => {
      host('avatar.preview.hide').hide();
      return null;
    },
    'avatar.preview.sequence': async ([s]) => {
      // Preview `sequence` limits.
      const clips = isObject(s) ? s.clips : undefined, blends = isObject(s) ? s.blend_s : undefined;
      if (!Array.isArray(clips) || clips.length < 1 || clips.length > 32
        || !clips.every((c) => typeof c === 'string' && bytes(c) >= 1 && bytes(c) <= 128)
        || !Array.isArray(blends) || blends.length !== clips.length - 1 || !blends.every((b) => finite(b) && b >= 0 && b <= 2)) {
        throw new BridgeFailure('invalid_args', '{clips: 1–32 of 1–128 bytes, blend_s: one fewer of 0–2}');
      }
      await host('avatar.preview.sequence').sequence(clips as string[], blends as number[]);
      return true;
    },
    'avatar.preview.onProgress': (args, page) => watch('avatar.preview.onProgress', host('avatar.preview.onProgress').progress)(args, page),
    'avatar.preview.onPosition': (args, page) => watch('avatar.preview.onPosition', host('avatar.preview.onPosition').position)(args, page),
    'avatar.preview.control': async ([c]) => {
      const preview = host('avatar.preview.control');
      if (isObject(c) && c.op === 'station' && id(c.station) && stationIds(c) && (c.skip === undefined || typeof c.skip === 'boolean')) {
        if (!preview.station) throw new BridgeFailure('not_implemented', 'avatar.preview.control station');
        await preview.station({ station: c.station, ...(id(c.camera) && { camera: c.camera }), ...(c.skip === true && { skip: true }) });
        return null;
      }
      if (!isObject(c) || !(c.op === 'pause' || c.op === 'resume' || (c.op === 'seek' && finite(c.at)))) {
        throw new BridgeFailure('invalid_args', "{op: 'pause' | 'resume'} | {op: 'seek', at: finite seconds} | {op: 'station', station, camera?, skip?}");
      }
      preview.control(c.op === 'seek' ? { op: 'seek', at: c.at as number } : { op: c.op });
      return null;
    },
    'avatar.preview.room': () => {
      const preview = host('avatar.preview.room');
      if (!preview.roomState) throw new BridgeFailure('not_implemented', 'avatar.preview.room');
      return preview.roomState();
    },
    'avatar.preview.facial': ([id]) => {
      const preview = host('avatar.preview.facial');
      if (!(id === null || (typeof id === 'string' && id !== ''))) throw new BridgeFailure('invalid_args', 'an emotion pose name, or null');
      return preview.facial(id);
    },
    'avatar.preview.playGenerated': ([id]) => {
      const preview = host('avatar.preview.playGenerated');
      if (typeof id !== 'string' || !GENERATED_ID.test(id)) throw new BridgeFailure('invalid_args', 'a generated clip id gm-<16 hex>');
      const agentd = ctx.agentd;
      if (!agentd) throw new BridgeFailure('offline', 'agentd is unreachable');
      return preview.playGenerated(async () => {
        const prefix = id.startsWith('mc-') ? `/mocap/clips/${id}` : `/motions/${id}`;
        const parts = [];
        for (const part of ['meta', 'keys'] as const) {
          const reply = await agentd.request('GET', `${prefix}/${part}`);
          if (reply.status !== 200) throw new BridgeFailure('failed', i18n.t('appMain:preview.generatedGone', { status: reply.status }));
          parts.push(reply.body);
        }
        // A clip's files are never rewritten: a load still reading one clip's pair cannot get another's.
        const root = generatedClipDir(ctx.config.supportDir ?? ''), dir = join(root, id);
        rmSync(root, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        const files: GeneratedFiles = { meta: join(dir, 'meta.json'), keys: join(dir, 'keys.bin') };
        writeFileSync(files.meta, parts[0]!);
        writeFileSync(files.keys, parts[1]!);
        return files;
      });
    },
    'avatar.preview.view': ([v]) => {
      const pan = isObject(v) ? (v.pan ?? [0, 0]) : null;
      const frame = isObject(v) ? (v.frame ?? [0, 0, 1, 1]) : null;
      if (!isObject(v) || !finite(v.turn) || !finite(v.zoom) || !(v.tilt === undefined || finite(v.tilt)) || !numbers(pan, 2)
        || !numbers(frame, 4) || !inside(frame)) {
        throw new BridgeFailure('invalid_args', '{turn, tilt?, zoom, pan?: [x, y], frame?: [x, y, w, h] inside 0–1}: finite numbers');
      }
      host('avatar.preview.view').view({ turn: v.turn as number, tilt: clamp((v.tilt as number | undefined) ?? 0, -80, 80),
        zoom: clamp(v.zoom as number, 0.1, 2), pan: [pan[0]!, pan[1]!], frame: [frame[0]!, frame[1]!, frame[2]!, frame[3]!] });
      return null;
    },
  };
}
