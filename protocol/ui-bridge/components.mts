// agentd's `GET /components` body (agent/agentd/api/components.py), and the downloads the shell follows.
import type { ServiceId, ShellPlatform } from './shell.mts';

/** The same platform names in the download index and in installed components. */
export const COMPONENT_PLATFORM = { mac: 'macos-arm64', windows: 'windows-x64' } as const satisfies Record<ShellPlatform, string>;

/** The card table's art, downloaded when first used (web/src/pages/settings/firstUse.tsx) as the built-in voice engine is. */
export const CARD_TABLE = 'props.cardtable';

/** The built-in GPT-SoVITS engine. */
export const VOICE_ENGINE = 'voice.gsv';

/** The services with 应用内置 and the component of each: shown on its service's card, not in 组件. agentd runs it straight from the store. */
export const SERVICE_COMPONENT = { motion: 'service.motion', mocap: 'service.mocap' } as const satisfies Partial<Record<ServiceId, string>>;
export type AppService = keyof typeof SERVICE_COMPONENT;

/** The motion models of the setting `motion_model` that service.motion itself does not hold, and the component of each; agentd's motion/installed.py WEIGHTS. */
export const MOTION_WEIGHTS = { 'hymotion-lite': 'motion.hymotion-lite', hymotion: 'motion.hymotion' } as const;
export const isServiceComponent = (id: string): boolean => Object.values<string>({ ...SERVICE_COMPONENT, ...MOTION_WEIGHTS }).includes(id);

/** `broken`: null, or why the store directory does not hold it (`missing`, `manifest`, `manifest:<field>`); the other fields are null then. */
export interface WireInstalledComponent {
  id: string;
  version: string;
  bytes: number | null;
  platform: string | null;
  broken: string | null;
}

/** `at`: when the listed entries were fetched (UTC `YYYY-MM-DDTHH:MM:SSZ`), null before any good fetch. */
export interface WireComponentIndex {
  state: 'absent' | 'loading' | 'ready' | 'failed';
  reason: string | null;
  at: string | null;
  url_set: boolean;
}

/** An index entry; `bytes` is the whole download, `installed_bytes` what it takes once installed. */
export interface WireComponentEntry {
  id: string;
  version: string;
  platform: string;
  kind: 'engine' | 'runtime' | 'weights';
  title: string;
  description: string;
  bytes: number;
  installed_bytes: number;
  requires: Record<string, string>;
  publisher: string;
  revoked: string | null;
  installable: boolean;
  /** It is for this computer, and only another version of the app can run it. */
  needs_app: boolean;
}

/** `fraction`: the archive's share on disk while downloading; `reason` once failed. */
export interface WireComponentJob {
  id: string;
  version: string;
  state: 'downloading' | 'verifying' | 'installing' | 'done' | 'failed';
  fraction: number | null;
  /** What `fraction` is of; null before agentd has the job. */
  bytes: number | null;
  reason: string | null;
}

export interface WireComponents {
  store: { installed: WireInstalledComponent[] };
  index: WireComponentIndex;
  available: WireComponentEntry[];
  jobs: WireComponentJob[];
}

/** app/electron/src/common/start-installs.ts, by component: its job, or the index when that has no version to install. */
export type StartInstalls = Record<string, WireComponentJob | WireComponentIndex>;

/** The job states of an install still under way. */
export const RUNNING: ReadonlySet<string> = new Set(['downloading', 'verifying', 'installing'] satisfies WireComponentJob['state'][]);

export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/** The oldest copies this app runs with: from 0.1.6 on gsv_server cuts the reply of a line it failed to speak; Pi's copies with only
 *  Pi's own version do not say which app they are for, as `requires` does since; from 1.1 on the card table's package has the format of
 *  the characters' (package_format.py); the motion service reads the text encoder that service.motion has from 1.2 on;
 *  the motion capture service is written for the websockets that service.mocap has from 1.3 on. */
export const OLDEST: Readonly<Record<string, string>> = { [VOICE_ENGINE]: '0.1.6', 'harness.pi': '1.10.0.1', [CARD_TABLE]: '1.1', 'service.motion': '1.2', 'service.mocap': '1.3' };
export const fits = (id: string, version: string): boolean => !Object.hasOwn(OLDEST, id) || compareVersions(version, OLDEST[id]!) >= 0;

/** The newest version of `id` this computer can install and this app runs with. */
export const offerOf = (body: WireComponents | null, id: string): WireComponentEntry | null =>
  body?.available.filter((e) => e.id === id && e.installable && fits(id, e.version)).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;

/** What the list says of `id` when offerOf has none: `revoked:<its reason>`, `needs_app` when only other versions of the app run what
 *  is there, null when it says nothing. */
export function refusal(body: WireComponents, id: string): string | null {
  const all = body.available.filter((e) => e.id === id), here = all.find((e) => e.needs_app || e.installable);
  const withdrawn = all.find((e) => e.revoked !== null && (!here || e.platform === here.platform));
  return withdrawn ? `revoked:${withdrawn.revoked}` : here ? 'needs_app' : null;
}

/** The same as an index that failed says it, or what the index says itself. */
export const refusalOf = (body: WireComponents, id: string): WireComponentIndex => {
  const reason = refusal(body, id);
  return reason === null ? body.index : { ...body.index, state: 'failed', reason };
};
