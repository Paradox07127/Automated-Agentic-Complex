// `avatar.preview.*`: the character page's live preview. Without a preview host (Windows for now) they are
// `not_implemented`, after the argument checks.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asObject, clamp } from '../../../../../protocol/ui-bridge/values.mts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { finite, isObject, utf8Bytes } from '../../common/json.ts';
import type { GeneratedFiles } from '../preview/controller.ts';
import type { CameraView } from '../preview/session.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';

/** A rect of the page's viewport in CSS px. */
export interface PreviewRect { x: number; y: number; w: number; h: number }

/** agentd's id of a generated (`GET /motions/<id>/meta|keys`) or mocap (`GET /mocap/clips/<id>/meta|keys`) clip. */
const GENERATED_ID = /^(?:gm|mc)-[0-9a-f]{16}$/;

/** Where the app instance of `supportDir` keeps the generated clip it plays last, in a folder of its id under its private temp dir. */
export const generatedClipDir = (supportDir: string): string => join(supportDir, 'tmp', 'generated');

const numbers = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(finite);
/** A frame of the output: x, y, w, h shares with w, h > 0, inside 0–1. */
const inside = ([x, y, w, h]: number[]) => x! >= 0 && y! >= 0 && w! > 0 && h! > 0 && x! + w! <= 1 && y! + h! <= 1;

export function previewOps(ctx: OpsContext): PageOps {
  const host = (op: string) => {
    if (!ctx.preview) throw new BridgeFailure('not_implemented', op);
    return ctx.preview;
  };
  /** The generated clip ids of the `avatar.preview.playGenerated` calls not answered yet. */
  const loading: string[] = [];
  return {
    'avatar.preview.show': ([r]) => {
      const preview = host('avatar.preview.show');
      if (!isObject(r) || ![r.x, r.y, r.w, r.h].every(finite) || !((r.w as number) > 0 && (r.h as number) > 0)
        || !(r.action === undefined || r.action === null || (typeof r.action === 'string' && r.action !== ''))
        || !(r.loop === undefined || r.loop === null || typeof r.loop === 'boolean')
        || !(r.request === undefined || (typeof r.request === 'number' && Number.isSafeInteger(r.request) && r.request >= 0))
        || !(r.stage === undefined || r.stage === null || r.stage === false || (r.stage === true && typeof r.action === 'string'))) {
        throw new BridgeFailure('invalid_args', '{x, y, w, h, action?, loop?, request?, stage?: with an action}');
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
      if (!isObject(c) || !(c.op === 'pause' || c.op === 'resume' || (c.op === 'seek' && finite(c.at)))) {
        throw new BridgeFailure('invalid_args', "{op: 'pause' | 'resume'} | {op: 'seek', at: finite seconds}");
      }
      preview.control(c.op === 'seek' ? { op: 'seek', at: c.at as number } : { op: c.op });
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
      const { agentd, config: { supportDir } } = ctx;
      if (!agentd) throw new BridgeFailure('offline', 'agentd is unreachable');
      if (!supportDir) throw new BridgeFailure('failed', 'support dir missing');
      const root = generatedClipDir(supportDir);
      loading.push(id);
      return preview.playGenerated(async () => {
        const prefix = id.startsWith('mc-') ? `/mocap/clips/${id}` : `/motions/${id}`;
        const parts = [];
        for (const part of ['meta', 'keys'] as const) {
          const reply = await agentd.request('GET', `${prefix}/${part}`);
          if (reply.status !== 200) throw new BridgeFailure('failed', i18n.t('appMain:preview.generatedGone', { status: reply.status }));
          parts.push(reply.body);
        }
        // A clip's files are never rewritten: a load still reading one clip's pair cannot get another's.
        const dir = join(root, id);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const files: GeneratedFiles = { meta: join(dir, 'meta.json'), keys: join(dir, 'keys.bin') };
        writeFileSync(files.meta, parts[0]!, { mode: 0o600 });
        writeFileSync(files.keys, parts[1]!, { mode: 0o600 });
        return files;
      }).finally(() => {
        loading.splice(loading.indexOf(id), 1);
        // The preview has taken or turned down this clip: what it plays now and what a call still running loads stay.
        if (!existsSync(root)) return;
        const playing = preview.generatedFiles();
        for (const other of readdirSync(root)) {
          if (!loading.includes(other) && (playing === null || dirname(playing.meta) !== join(root, other))) {
            rmSync(join(root, other), { recursive: true, force: true });
          }
        }
      });
    },
    'avatar.preview.view': ([v]) => {
      const { turn, zoom, tilt = 0, pan = [0, 0], frame = [0, 0, 1, 1] } = asObject(v) ?? {};
      if (!finite(turn) || !finite(zoom) || !finite(tilt) || !numbers(pan, 2) || !numbers(frame, 4) || !inside(frame)) {
        throw new BridgeFailure('invalid_args', '{turn, tilt?, zoom, pan?: [x, y], frame?: [x, y, w, h] inside 0–1}: finite numbers');
      }
      host('avatar.preview.view').view({ turn, tilt: clamp(tilt, -80, 80), zoom: clamp(zoom, 0.1, 2), pan: pan as CameraView['pan'], frame: frame as CameraView['frame'] });
      return null;
    },
  };
}
