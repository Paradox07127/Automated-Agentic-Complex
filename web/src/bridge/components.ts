// `components.list` (app/electron/src/main/ops/components.ts) and agentd's `GET /components` body
// (agent/agentd/api/components.py), re-exported by protocol.ts.

/** A component the shell launches with: the app's own copy, or the one agentd installed in the component store. */
export interface ComponentInUse {
  id: string;
  version: string;
  bytes: number;
  source: 'bundle' | 'store';
}

/** Main surface only. */
export interface ComponentsOps {
  /** null outside a packaged app, whose parts are the checkout's. */
  list(): Promise<ComponentInUse[] | null>;
}

/** The card table's art, downloaded when first used (pages/settings/firstUse.tsx) as the built-in voice engine is. */
export const CARD_TABLE = 'props.cardtable';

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
