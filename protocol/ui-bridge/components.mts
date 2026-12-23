// agentd's `GET /components` body (agent/agentd/api/components.py), and the downloads the shell begins at its start.

/** The card table's art, downloaded when first used (web/src/pages/settings/firstUse.tsx) as the built-in voice engine is. */
export const CARD_TABLE = 'props.cardtable';

/** The built-in GPT-SoVITS engine. */
export const VOICE_ENGINE = 'voice.gsv';
/** The mocap service's component: shown on its card under 应用内置, not in 组件. agentd runs it straight from the store. */
export const MOCAP_SERVICE = 'service.mocap';

/** `broken`: null, or why the store directory does not hold it (`missing`, `manifest`, `manifest:<field>`); the other fields are null then. */
export interface WireInstalledComponent {
  id: string;
  version: string;
  bytes: number | null;
  files: number | null;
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

/** An index entry; `bytes` is its archive's size, `installed_bytes` its files' once unpacked. */
export interface WireComponentEntry {
  id: string;
  version: string;
  platform: string;
  kind: 'engine' | 'runtime' | 'weights';
  title: string;
  description: string;
  bytes: number;
  installed_bytes: number;
  url: string;
  sha256: string;
  requires: Record<string, string>;
  publisher: string;
  revoked: string | null;
  installable: boolean;
}

/** `fraction`: the archive's share on disk while downloading; `reason` once failed. */
export interface WireComponentJob {
  id: string;
  version: string;
  op: 'install';
  state: 'downloading' | 'verifying' | 'installing' | 'done' | 'failed';
  fraction: number | null;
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

/** The newest version of `id` this computer can install. */
export const offerOf = (body: WireComponents | null, id: string): WireComponentEntry | null =>
  body?.available.filter((e) => e.id === id && e.installable).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
