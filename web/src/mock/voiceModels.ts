// The Breeze model library (voice/breeze_models.py state()) in agentd's shapes. `demo=voice-breeze-none` has no model yet,
// `voice-breeze-job` a download under way, `voice-breeze-failed` a download whose file did not match; any other page has q8_0 current.
// The GPT-SoVITS base model (voice_provider.py base_wire) beside it, under any demo: `base=absent`, `base=downloading`, `base=failed`,
// `base=old` (ready, one old version left beside it), else downloading under `voice-builtin-base`, not downloaded at the board's 1.2 GB under
// `board=1` and ready elsewhere; in use under the `voice-builtin` demos, which speak through it.
import type { WireVoiceBaseModel, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../domain/wire';
import { shellPlatform } from '../bridge/platformText';
import type { MockResponse, MockRoute } from './types';
import { hashQuery } from '../ui/pageQuery';

const CATALOG: WireVoiceModel[] = [
  { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 3.8, default: true, installed: false, current: false, source: null },
  { id: 'q4_k', name: 'Q4_K', precision: 'q4_k', bytes: 2_538_909_376, estimate_gib: 2.9, default: false, installed: false, current: false, source: null },
  { id: 'f16', name: 'F16', precision: 'f16', bytes: 6_279_630_784, estimate_gib: 6.6, default: false, installed: false, current: false, source: null },
];
const HF = 'huggingface@e4fae64';
/** breeze_models.json's win_vram_gib; CATALOG holds its mac_ram_gib. */
const WIN_VRAM: Readonly<Record<string, number>> = { q8_0: 4.7, q4_k: 3.5, f16: 7.2 };

/** The library each demo opens with. */
function opening(): WireVoiceModels {
  const demo = hashQuery().get('demo');
  const job = (state: WireVoiceModelJob['state'], fraction: number, reason: string | null): WireVoiceModelJob =>
    ({ id: 'q8_0', source: 'huggingface', fraction, bytes: Math.round(fraction * CATALOG[0]!.bytes), state, reason });
  const models = shellPlatform() === 'windows' ? CATALOG.map((m) => ({ ...m, estimate_gib: WIN_VRAM[m.id]! })) : CATALOG;
  if (demo === 'voice-breeze-none') return { models, job: null, current: null };
  if (demo === 'voice-breeze-job') return { models, job: job('downloading', 0.42, null), current: null };
  if (demo === 'voice-breeze-failed') return { models, job: job('failed', 1, 'sha_mismatch'), current: null };
  return { models: models.map((m) => (m.id === 'q8_0' ? { ...m, installed: true, current: true, source: HF } : m)), job: null, current: 'q8_0' };
}

let lib: WireVoiceModels | null = null;
const now = (): WireVoiceModels => (lib ??= opening());
const ok = (): MockResponse => ({ status: 200, body: now() });
const set = (patch: Partial<WireVoiceModels>, models = now().models): MockResponse => {
  lib = { ...now(), ...patch, models };
  return ok();
};
const busy = (): MockResponse | null => (now().job && now().job!.state !== 'failed' ? { status: 409, body: { error: 'busy' } } : null);
const idOf = (body: unknown): string => String((body as { id?: unknown } | null)?.id ?? '');

const BASE_BYTES = 2_636_117_526;
const BOARD_BYTES = 1_200_000_000;
const BASE_READY: WireVoiceBaseModel = {
  state: 'ready', fraction: 1, bytes_done: BASE_BYTES, bytes_total: BASE_BYTES, reason: null, version: 'gsv-v5-9bee803', variant: 'v5turbo', in_use: false, old: [],
};

/** The base model each demo opens with. */
function baseOpening(): WireVoiceBaseModel {
  const in_use = (hashQuery().get('demo') ?? '').startsWith('voice-builtin');
  const board = hashQuery().get('board') === '1';
  const absent: WireVoiceBaseModel = { ...BASE_READY, state: 'absent', fraction: null, bytes_done: null, bytes_total: board ? BOARD_BYTES : BASE_BYTES, in_use };
  switch (hashQuery().get('base') ?? (hashQuery().get('demo') === 'voice-builtin-base' ? 'downloading' : board ? 'absent' : null)) {
    case 'absent':
      return absent;
    case 'downloading':
      return { ...absent, state: 'downloading', fraction: 0.42, bytes_done: Math.round(0.42 * absent.bytes_total) };
    case 'failed':
      return { ...absent, state: 'failed', reason: 'download:gsv-ar-q8.gguf' };
    case 'old':
      return { ...BASE_READY, in_use, old: [{ version: 'gsv-v5-0c1d2e3', bytes: 2_412_000_000, modified: Date.UTC(2026, 11, 3, 12) / 1000 }] };
    default:
      return { ...BASE_READY, in_use };
  }
}

let base: WireVoiceBaseModel | null = null;
const baseNow = (): WireVoiceBaseModel => (base ??= baseOpening());
const baseSet = (patch: Partial<WireVoiceBaseModel>): MockResponse => {
  base = { ...baseNow(), ...patch };
  return { status: 200, body: base };
};
const baseRuns = () => baseNow().state === 'downloading' || baseNow().state === 'verifying';
const baseStart = (fraction: number): MockResponse =>
  baseRuns() || baseNow().state === 'ready' ? baseSet({}) : baseSet({ state: 'downloading', fraction, bytes_done: Math.round(fraction * baseNow().bytes_total), reason: null });
const baseAbsent: Partial<WireVoiceBaseModel> = { state: 'absent', fraction: null, bytes_done: null, reason: null };

export const routes: MockRoute[] = [
  { method: 'GET', path: '/voice/base', handler: () => baseSet({}) },
  { method: 'POST', path: '/voice/base/retry', handler: () => baseStart(0.05) },
  { method: 'POST', path: '/voice/base/cancel', handler: () => baseSet(baseAbsent) },
  { method: 'POST', path: '/voice/base/import', handler: () => baseStart(0.1) },
  { method: 'DELETE', path: '/voice/base', handler: () => (baseRuns() ? { status: 409, body: { error: 'busy' } } : baseSet(baseAbsent)) },
  {
    method: 'DELETE',
    path: '/voice/base/old/:version',
    handler: ({ params }) =>
      params.version === baseNow().version ? { status: 409, body: { error: 'current' } } : baseSet({ old: baseNow().old.filter((o) => o.version !== params.version) }),
  },
  { method: 'GET', path: '/voice/models', handler: ok },
  {
    method: 'POST',
    path: '/voice/models/download',
    handler: ({ body }) => {
      const m = now().models.find((x) => x.id === idOf(body));
      if (!m) return { status: 404, body: { error: 'unknown_model' } };
      return busy() ?? set({ job: { id: m.id, source: 'huggingface', fraction: 0.05, bytes: Math.round(0.05 * m.bytes), state: 'downloading', reason: null } });
    },
  },
  { method: 'POST', path: '/voice/models/cancel', handler: () => set({ job: null }) },
  {
    method: 'POST',
    path: '/voice/models/import',
    handler: () => {
      const job: WireVoiceModelJob = { id: 'imported-1', source: null, fraction: 0.1, bytes: 310_000_000, state: 'importing', reason: null };
      return busy() ?? (set({ job }), { status: 202, body: { job } });
    },
  },
  {
    method: 'POST',
    path: '/voice/models/activate',
    handler: ({ body }) => {
      const id = idOf(body);
      return set({ current: id }, now().models.map((m) => ({ ...m, current: m.id === id })));
    },
  },
  {
    method: 'DELETE',
    path: '/voice/models/:id',
    handler: ({ params }) =>
      set({ current: now().current === params.id ? null : now().current },
        now().models.map((m) => (m.id === params.id ? { ...m, installed: false, current: false, source: null } : m))),
  },
];
