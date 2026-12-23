// agentd's component catalog for the fake bridge (GET /components and its POSTs), and the shell's `components.list`: a bundled
// voice engine with a newer version downloading, an engine whose install failed, and a revoked runtime.
import type { ComponentInUse, WireComponentEntry, WireComponentJob, WireComponents } from '../bridge/components';
import type { MockRoute } from './types';
import { hashQuery } from '../ui/pageQuery';

const IN_USE: readonly ComponentInUse[] = [
  { id: 'harness.pi', version: '1.0.0', bytes: 190_840_832, source: 'bundle' },
  { id: 'voice.gsv', version: '1.0.0', bytes: 412_090_368, source: 'bundle' },
  { id: 'props.cardtable', version: '1.0.0', bytes: 31_457_280, source: 'bundle' },
];

/** `demo=first-use`: the voice engine and the card table are not in the app, and install in FIRST_USE_MS; `demo=first-use-fail`: they fail halfway. */
const firstUse = () => hashQuery().get('demo')?.startsWith('first-use') === true;
const FIRST_USE_MS = 8000;
/** When each install of the first-use demo began. */
const begun = new Map<string, number>();

function firstUseJobs(): WireComponentJob[] {
  const fails = hashQuery().get('demo') === 'first-use-fail';
  return [...begun].map(([id, at]) => {
    const part = (performance.now() - at) / FIRST_USE_MS;
    const state = fails && part > 0.5 ? 'failed' : part < 1 ? 'downloading' : 'done';
    return { id, version: '1.1.0', op: 'install', state, fraction: state === 'downloading' ? part : null, reason: state === 'failed' ? 'sha256' : null };
  });
}

export function componentsInUse(): ComponentInUse[] {
  if (!firstUse()) return IN_USE.map((c) => ({ ...c }));
  const done = firstUseJobs().filter((j) => j.state === 'done').map((j) => j.id);
  return IN_USE.filter((c) => c.id === 'harness.pi' || done.includes(c.id)).map((c) => (c.id === 'harness.pi' ? { ...c } : { ...c, version: '1.1.0', source: 'store' }));
}

const entry = (e: Pick<WireComponentEntry, 'id' | 'version' | 'kind' | 'title' | 'bytes'> & Partial<WireComponentEntry>): WireComponentEntry => ({
  platform: 'macos-arm64', description: '', url: `https://example.invalid/${e.id}-${e.version}.tar.gz`, sha256: '0'.repeat(64),
  requires: {}, installed_bytes: e.bytes * 2, publisher: 'Agentic Complex', revoked: null, installable: true, ...e,
});

const AVAILABLE: readonly WireComponentEntry[] = [
  entry({ id: 'voice.gsv', version: '1.1.0', kind: 'engine', title: 'GPT-SoVITS 引擎', bytes: 398_458_880 }),
  entry({ id: 'props.cardtable', version: '1.1.0', kind: 'weights', title: '牌桌素材', bytes: 31_457_280 }),
  entry({ id: 'service.mocap', version: '1.0', kind: 'engine', title: 'Motion capture service', bytes: 237_771_514, installed_bytes: 529_000_000 }),
  entry({ id: 'engine.mocap', version: '2.0.0', kind: 'engine', title: 'Video Mocap Engine', bytes: 1_288_490_188 }),
  entry({ id: 'runtime.cuda', version: '12.4', kind: 'runtime', title: 'CUDA Runtime', bytes: 2_147_483_648, revoked: '签名密钥已轮换', installable: false }),
];

/** GET /components: the index read at 11:20 local, the voice engine's update at 42 % and the mocap engine's install failed.
 *  The voice demos (`demo=voice-…`) show the engine with its update offered, not downloading. */
export function componentsBody(): WireComponents {
  const voiceDemo = hashQuery().get('demo')?.startsWith('voice-') === true;
  return {
    store: { installed: [] },
    index: { state: 'ready', reason: null, at: '2026-12-04T03:20:00Z', url_set: true },
    available: AVAILABLE.map((e) => ({ ...e, requires: { ...e.requires } })),
    jobs: firstUse() ? firstUseJobs() : [
      ...(voiceDemo ? [] : [{ id: 'voice.gsv', version: '1.1.0', op: 'install' as const, state: 'downloading' as const, fraction: 0.42, reason: null }]),
      { id: 'engine.mocap', version: '2.0.0', op: 'install', state: 'failed', fraction: null, reason: 'sha256' },
    ],
  };
}

export const routes: MockRoute[] = [
  { method: 'GET', path: '/components', handler: () => ({ status: 200, body: componentsBody() }) },
  { method: 'POST', path: '/components/refresh', handler: () => ({ status: 200, body: componentsBody() }) },
  {
    method: 'POST',
    path: '/components/install',
    handler: ({ body }) => {
      const { id, version } = (body ?? {}) as { id?: string; version?: string };
      const found = AVAILABLE.find((e) => e.id === id && e.version === version);
      if (!found) return { status: 404, body: { error: 'unknown_component' } };
      if (!found.installable) return { status: 409, body: { error: 'not_installable' } };
      if (firstUse()) begun.set(found.id, performance.now());
      const now = componentsBody();
      return { status: 202, body: { ...now, jobs: [...now.jobs.filter((j) => j.id !== found.id),
        { id: found.id, version: found.version, op: 'install', state: 'downloading', fraction: 0, reason: null }] } };
    },
  },
  {
    method: 'POST',
    path: '/components/cancel',
    handler: ({ body }) => {
      begun.delete((body as { id?: string } | null)?.id ?? '');
      const now = componentsBody();
      return { status: 200, body: { ...now, jobs: now.jobs.filter((j) => j.id !== (body as { id?: string } | null)?.id) } };
    },
  },
  { method: 'POST', path: '/components/remove', handler: () => ({ status: 404, body: { error: 'not_installed' } }) },
];
