// `avatar.preview.*`: the character page's live preview.
import { DANCE_FOV, DANCE_SHOTS } from '../../../../../protocol/ui-bridge/dances.mts';
import { asObject, clamp } from '../../../../../protocol/ui-bridge/values.mts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { finite, isObject, oneOf, utf8Bytes } from '../../common/json.ts';
import { danceLookArg } from '../../common/dances.ts';
import { playControlArg } from '../../common/play-control.ts';
import type { GeneratedFiles } from '../preview/controller.ts';
import type { CameraView } from '../preview/session.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';

/** A rect of the page's viewport in CSS px. */
export interface PreviewRect { x: number; y: number; w: number; h: number }

/** agentd's id of one of her motions. */
const GENERATED_ID = /^gm-[0-9a-f]{16}$/;

const numbers = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(finite);
/** A frame of the output: x, y, w, h shares with w, h > 0, inside 0–1. */
const inside = ([x, y, w, h]: number[]) => x! >= 0 && y! >= 0 && w! > 0 && h! > 0 && x! + w! <= 1 && y! + h! <= 1;

export function previewOps(ctx: OpsContext): PageOps {
  const host = (op: string) => {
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
        || !(r.stage === undefined || r.stage === null || typeof r.stage === 'boolean')) {
        throw new BridgeFailure('invalid_args', '{x, y, w, h, action?, loop?, request?, stage?}');
      }
      return preview.show({ x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number },
        typeof r.action === 'string' ? r.action : null, r.loop === true, typeof r.request === 'number' ? r.request : 0, r.stage === true);
    },
    'avatar.preview.hide': () => {
      host('avatar.preview.hide').hide();
      return null;
    },
    'avatar.preview.sequence': async ([s]) => {
      const { clips, blend_s: blends } = asObject(s) ?? {};
      if (!Array.isArray(clips) || clips.length < 1 || clips.length > 32
        || !clips.every((c) => typeof c === 'string' && c !== '' && utf8Bytes(c) <= 128)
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
      preview.control(playControlArg(c));
      return null;
    },
    'avatar.preview.facial': ([id]) => {
      const preview = host('avatar.preview.facial');
      if (!(id === null || (typeof id === 'string' && id !== ''))) throw new BridgeFailure('invalid_args', 'an emotion pose name, or null');
      return preview.facial(id);
    },
    'avatar.preview.playGenerated': ([id]) => {
      const preview = host('avatar.preview.playGenerated');
      if (typeof id !== 'string' || !GENERATED_ID.test(id)) throw new BridgeFailure('invalid_args', 'a generated clip id gm-<16 hex>');
      return preview.playGenerated(async () => {
        const { status, body: files } = await ctx.agentd.json('GET', `/motions/${id}/files`);
        if (status !== 200) throw new BridgeFailure('failed', i18n.t('appMain:preview.generatedGone', { status }));
        return files as unknown as GeneratedFiles;
      });
    },
    'avatar.preview.view': ([v]) => {
      const { turn, zoom, tilt = 0, pan = [0, 0], frame = [0, 0, 1, 1], silhouette = 0, free = false,
        shot = 'full', fov = DANCE_FOV.rest, aspect = 0 } = asObject(v) ?? {};
      if (!finite(turn) || !finite(zoom) || !finite(tilt) || !finite(silhouette) || !numbers(pan, 2) || !numbers(frame, 4) || !inside(frame) || typeof free !== 'boolean'
        || !oneOf(DANCE_SHOTS, shot) || !finite(fov) || !finite(aspect)) {
        throw new BridgeFailure('invalid_args', '{turn, tilt?, zoom, pan?: [x, y], frame?: [x, y, w, h] inside 0–1, silhouette?, free?: boolean, shot?: full | half | close, fov?, aspect?}: finite numbers');
      }
      host('avatar.preview.view').view({ turn, tilt: clamp(tilt, -80, 80), zoom: clamp(zoom, 0.1, 2), pan: pan as CameraView['pan'], frame: frame as CameraView['frame'],
        silhouette: clamp(silhouette, 0, 1), free, shot, fov: clamp(fov, DANCE_FOV.min, DANCE_FOV.max), aspect });
      return null;
    },
    'avatar.preview.look': ([values]) => {
      host('avatar.preview.look').tryLook(danceLookArg(values));
      return null;
    },
  };
}
