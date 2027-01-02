// The Breeze model library (voice/breeze_models.py state()) in agentd's shapes, with q8_0 current, and the GPT-SoVITS base model
// (voice_provider.py base_wire), ready and not in use.
import type { WireRecognizerModel, WireVoiceBaseModel, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../domain/wire';
import { shellPlatform } from '../bridge/platformText';
import type { MockResponse, MockRoute } from './types';
import { bad, ok } from './respond';

const CATALOG: WireVoiceModel[] = [
  { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 3.8, default: true, installed: false, current: false, source: null, update_available: false, partial_bytes: 0 },
  { id: 'q4_k', name: 'Q4_K', precision: 'q4_k', bytes: 2_538_909_376, estimate_gib: 2.9, default: false, installed: false, current: false, source: null, update_available: false, partial_bytes: 0 },
  { id: 'f16', name: 'F16', precision: 'f16', bytes: 6_279_630_784, estimate_gib: 6.6, default: false, installed: false, current: false, source: null, update_available: false, partial_bytes: 0 },
];
const HF = 'huggingface@e4fae64';
/** breeze_models.json's win_vram_gib; CATALOG holds its mac_ram_gib. */
const WIN_VRAM: Readonly<Record<string, number>> = { q8_0: 4.7, q4_k: 3.5, f16: 7.2 };

function opening(): WireVoiceModels {
  const models = shellPlatform() === 'windows' ? CATALOG.map((m) => ({ ...m, estimate_gib: WIN_VRAM[m.id]! })) : CATALOG;
  return { models: models.map((m) => (m.id === 'q8_0' ? { ...m, installed: true, current: true, source: HF } : m)), job: null, current: 'q8_0' };
}

let lib: WireVoiceModels | null = null;
const now = (): WireVoiceModels => (lib ??= opening());
const set = (patch: Partial<WireVoiceModels>, models = now().models): MockResponse => {
  lib = { ...now(), ...patch, models };
  return ok(now());
};
const busy = (): MockResponse | null => (now().job && now().job!.state !== 'failed' ? bad('busy', 409) : null);
const idOf = (body: unknown): string => String((body as { id?: unknown } | null)?.id ?? '');

const BASE_BYTES = 2_636_117_526;
const BASE_READY: WireVoiceBaseModel = {
  state: 'ready', fraction: 1, bytes_done: BASE_BYTES, bytes_total: BASE_BYTES, reason: null, version: 'gsv-v5-9bee803', in_use: false, disk_bytes: BASE_BYTES,
};

let base = BASE_READY;
let previous: WireVoiceBaseModel = BASE_READY;
const baseSet = (patch: Partial<WireVoiceBaseModel>): MockResponse => {
  base = { ...base, ...patch };
  return ok(base);
};
const baseRuns = () => base.state === 'downloading' || base.state === 'verifying';
const baseStart = (fraction: number, importing = false): MockResponse => {
  if (baseRuns() || (!importing && base.state === 'ready')) return baseSet({});
  previous = base;
  return baseSet({ state: 'downloading', fraction, bytes_done: Math.round(fraction * base.bytes_total), reason: null });
};
const baseAbsent: Partial<WireVoiceBaseModel> = { state: 'absent', fraction: null, bytes_done: null, reason: null, disk_bytes: 0 };

const REC_BYTES = 239_549_735;
let recognizer: WireRecognizerModel = {
  state: 'absent', fraction: null, bytes_done: null, bytes_total: REC_BYTES, reason: null, version: 'sensevoice-c71f0ce0', disk_bytes: 0, used: false,
};
const recSet = (patch: Partial<WireRecognizerModel>): MockResponse => {
  recognizer = { ...recognizer, ...patch };
  return ok(recognizer);
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/voice/base', handler: () => baseSet({}) },
  { method: 'POST', path: '/voice/base/retry', handler: () => baseStart(0.05) },
  { method: 'POST', path: '/voice/base/cancel', handler: () => baseSet(baseRuns() ? previous : {}) },
  { method: 'POST', path: '/voice/base/import', handler: () => baseStart(0.1, true) },
  { method: 'DELETE', path: '/voice/base', handler: () => (baseRuns() ? bad('busy', 409) : baseSet(baseAbsent)) },
  { method: 'GET', path: '/recognizer/model', handler: () => recSet({}) },
  { method: 'POST', path: '/recognizer/model/download', handler: () => (recognizer.state === 'downloading' || recognizer.state === 'ready' ? recSet({}) : recSet({ state: 'downloading', fraction: 0.1, bytes_done: Math.round(0.1 * REC_BYTES), reason: null })) },
  { method: 'POST', path: '/recognizer/model/cancel', handler: () => recSet(recognizer.state === 'downloading' ? { state: 'absent', fraction: null, bytes_done: null, reason: null } : {}) },
  { method: 'DELETE', path: '/recognizer/model', handler: () => (recognizer.state === 'downloading' || recognizer.state === 'verifying' ? bad('busy', 409) : recSet({ state: 'absent', fraction: null, bytes_done: null, reason: null, disk_bytes: 0 })) },
  { method: 'GET', path: '/voice/models', handler: () => ok(now()) },
  {
    method: 'POST',
    path: '/voice/models/download',
    handler: ({ body }) => {
      const m = now().models.find((x) => x.id === idOf(body));
      if (!m) return bad('unknown_model', 404);
      return busy() ?? set({ job: { id: m.id, source: 'huggingface', fraction: 0.05, bytes_done: Math.round(0.05 * m.bytes), bytes_total: m.bytes, state: 'downloading', reason: null } });
    },
  },
  { method: 'POST', path: '/voice/models/cancel', handler: () => set({ job: null }) },
  {
    method: 'POST',
    path: '/voice/models/import',
    handler: () => {
      const job: WireVoiceModelJob = { id: 'imported-1', source: null, fraction: 0.1, bytes_done: 310_000_000, bytes_total: 3_100_000_000, state: 'importing', reason: null };
      return busy() ?? (set({ job }), ok({ job }, 202));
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
        now().models.map((m) => (m.id === params.id ? { ...m, installed: false, current: false, source: null, update_available: false, partial_bytes: 0 } : m))),
  },
];
