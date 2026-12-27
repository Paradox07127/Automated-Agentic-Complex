// agentd's component catalog for the fake bridge (GET /components and its POSTs), and the shell's `components.list`: a bundled
// voice engine with a newer version downloading, an engine whose install failed, and a revoked runtime. The motion and mocap
// services' components are not installed; `demo=service-loading` in the page URL has them downloading, `demo=service-installed` installed.
import type { ComponentInUse } from '../bridge/components';
import { hashQuery } from '../ui/pageQuery';
import { isServiceComponent, type WireComponentEntry, type WireComponents } from '../../../protocol/ui-bridge/components.mts';
import type { MockRoute } from './types';

const IN_USE: readonly ComponentInUse[] = [
  { id: 'harness.pi', version: '1.0.0', bytes: 190_840_832, source: 'bundle' },
  { id: 'voice.gsv', version: '1.0.0', bytes: 412_090_368, source: 'bundle' },
  { id: 'props.cardtable', version: '1.1.0', bytes: 31_457_280, source: 'bundle' },
];

export const componentsInUse = (): ComponentInUse[] => IN_USE.map((c) => ({ ...c }));

const entry = (e: Pick<WireComponentEntry, 'id' | 'version' | 'kind' | 'title' | 'bytes'> & Partial<WireComponentEntry>): WireComponentEntry => ({
  platform: 'macos-arm64', description: '', url: `https://example.invalid/${e.id}-${e.version}.tar.gz`, sha256: '0'.repeat(64),
  requires: {}, installed_bytes: e.bytes * 2, publisher: 'Agentic Complex', revoked: null, installable: true, needs_app: false, ...e,
});

const AVAILABLE: readonly WireComponentEntry[] = [
  entry({ id: 'voice.gsv', version: '1.1.0', kind: 'engine', title: 'GPT-SoVITS 引擎', bytes: 398_458_880 }),
  entry({ id: 'props.cardtable', version: '1.2.0', kind: 'weights', title: '牌桌素材', bytes: 31_457_280 }),
  entry({ id: 'service.motion', version: '1.2', kind: 'engine', title: 'Motion generation service', bytes: 1_255_000_000, installed_bytes: 2_200_000_000 }),
  entry({ id: 'motion.hymotion-lite', version: '1.0', kind: 'weights', title: 'HY-Motion 1.0 Lite', bytes: 6_957_035_390, installed_bytes: 6_957_035_390 }),
  entry({ id: 'motion.hymotion', version: '1.0', kind: 'weights', title: 'HY-Motion 1.0', bytes: 9_285_206_366, installed_bytes: 9_285_206_366 }),
  entry({ id: 'service.mocap', version: '1.0', kind: 'engine', title: 'Motion capture service', bytes: 238_738_605, installed_bytes: 573_000_000 }),
  entry({ id: 'engine.mocap', version: '2.0.0', kind: 'engine', title: 'Video Mocap Engine', bytes: 1_288_490_188 }),
  entry({ id: 'runtime.cuda', version: '12.4', kind: 'runtime', title: 'CUDA Runtime', bytes: 2_147_483_648, revoked: '签名密钥已轮换', installable: false }),
];

/** GET /components: the index read at 11:20 local, the voice engine's update at 42 % and the mocap engine's install failed. */
export function componentsBody(): WireComponents {
  const demo = hashQuery().get('demo'), services = AVAILABLE.filter((e) => isServiceComponent(e.id) && e.kind === 'engine');
  return {
    store: { installed: demo !== 'service-installed' ? [] : services.map((e) => ({ id: e.id, version: e.version, bytes: e.installed_bytes, platform: e.platform, broken: null })) },
    index: { state: 'ready', reason: null, at: '2026-12-04T03:20:00Z', url_set: true },
    available: AVAILABLE.map((e) => ({ ...e, requires: { ...e.requires } })),
    jobs: [
      { id: 'voice.gsv', version: '1.1.0', op: 'install', state: 'downloading', fraction: 0.42, reason: null },
      { id: 'engine.mocap', version: '2.0.0', op: 'install', state: 'failed', fraction: null, reason: 'sha256' },
      ...(demo !== 'service-loading' ? [] : services.map((e) => ({ id: e.id, version: e.version, op: 'install' as const, state: 'downloading' as const, fraction: 0.37, reason: null }))),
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
      const now = componentsBody();
      return { status: 202, body: { ...now, jobs: [...now.jobs.filter((j) => j.id !== found.id),
        { id: found.id, version: found.version, op: 'install', state: 'downloading', fraction: 0, reason: null }] } };
    },
  },
  {
    method: 'POST',
    path: '/components/cancel',
    handler: ({ body }) => {
      const now = componentsBody();
      return { status: 200, body: { ...now, jobs: now.jobs.filter((j) => j.id !== (body as { id?: string } | null)?.id) } };
    },
  },
  { method: 'POST', path: '/components/remove', handler: () => ({ status: 404, body: { error: 'not_installed' } }) },
];
