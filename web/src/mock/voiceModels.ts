// The Breeze model library (voice/breeze_models.py state()) in agentd's shapes. `demo=voice-breeze-none` has no model yet,
// `voice-breeze-job` a download under way, `voice-breeze-failed` a download whose file did not match; any other page has Q8_0 current.
import type { WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../domain/wire';
import { shellPlatform } from '../bridge/platformText';
import { hashParam } from './fixtures';
import type { MockResponse, MockRoute } from './types';

const CATALOG: WireVoiceModel[] = [
  { id: 'Q8_0', name: 'Q8_0', precision: 'Q8_0', bytes: 3_568_844_480, estimate_gib: 3.8, default: true, installed: false, current: false, source: null },
  { id: 'q4_k', name: 'Q4_K', precision: 'q4_k', bytes: 2_538_909_376, estimate_gib: 2.9, default: false, installed: false, current: false, source: null },
  { id: 'f16', name: 'F16', precision: 'f16', bytes: 6_279_630_784, estimate_gib: 6.6, default: false, installed: false, current: false, source: null },
];
const HF = 'huggingface@e4fae64';
/** breeze_models.json's win_vram_gib; CATALOG holds its mac_ram_gib. */
const WIN_VRAM: Readonly<Record<string, number>> = { Q8_0: 4.7, q4_k: 3.5, f16: 7.2 };

/** The library each demo opens with. */
function opening(): WireVoiceModels {
  const demo = hashParam('demo');
  const job = (state: WireVoiceModelJob['state'], fraction: number, reason: string | null): WireVoiceModelJob =>
    ({ id: 'Q8_0', source: 'huggingface', fraction, bytes: CATALOG[0]!.bytes, state, reason });
  const models = shellPlatform() === 'windows' ? CATALOG.map((m) => ({ ...m, estimate_gib: WIN_VRAM[m.id]! })) : CATALOG;
  if (demo === 'voice-breeze-none') return { models, job: null, current: null };
  if (demo === 'voice-breeze-job') return { models, job: job('downloading', 0.42, null), current: null };
  if (demo === 'voice-breeze-failed') return { models, job: job('failed', 1, 'sha_mismatch'), current: null };
  return { models: models.map((m) => (m.id === 'Q8_0' ? { ...m, installed: true, current: true, source: HF } : m)), job: null, current: 'Q8_0' };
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

export const routes: MockRoute[] = [
  { method: 'GET', path: '/voice/models', handler: ok },
  {
    method: 'POST',
    path: '/voice/models/download',
    handler: ({ body }) => {
      const m = now().models.find((x) => x.id === idOf(body));
      if (!m) return { status: 404, body: { error: 'unknown_model' } };
      return busy() ?? set({ job: { id: m.id, source: 'huggingface', fraction: 0.05, bytes: m.bytes, state: 'downloading', reason: null } });
    },
  },
  { method: 'POST', path: '/voice/models/cancel', handler: () => set({ job: null }) },
  {
    method: 'POST',
    path: '/voice/models/import',
    handler: () => {
      const job: WireVoiceModelJob = { id: 'imported-1', source: null, fraction: 0.1, bytes: 3_100_000_000, state: 'importing', reason: null };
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
