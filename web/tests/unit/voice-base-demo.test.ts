import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WireVoiceBaseModel, WireVoiceModels } from '../../src/domain/wire';
import type { MockRequest, MockRoute } from '../../src/mock/types';

async function call(hash: string, method: MockRequest['method'], path: string, body: unknown = null): Promise<unknown> {
  window.location.hash = hash;
  vi.resetModules();
  const { routes } = (await import('../../src/mock/voiceModels')) as { routes: MockRoute[] };
  const route = routes.find((r) => r.method === method && r.path === path)!;
  const res = await route.handler({ method, path, params: {}, query: new URLSearchParams(), body });
  return res.body;
}

afterEach(() => {
  window.location.hash = '';
});

describe('voice demo mock', () => {
  it('opens the base-downloading demo with its base model downloading', async () => {
    const base = (await call('#/character?demo=voice-builtin-base', 'GET', '/voice/base')) as WireVoiceBaseModel;
    expect(base.state).toBe('downloading');
    expect(base.fraction).toBe(0.42);
  });

  it('opens the board demo with its base model not downloaded, 1.2 GB as the board has it', async () => {
    const base = (await call('#/features?view=list&board=1', 'GET', '/voice/base')) as WireVoiceBaseModel;
    expect([base.state, base.bytes_total]).toEqual(['absent', 1_200_000_000]);
  });

  it('opens the built-in demo with its base model ready', async () => {
    const base = (await call('#/character?demo=voice-builtin', 'GET', '/voice/base')) as WireVoiceBaseModel;
    expect(base.state).toBe('ready');
  });

  it('names Breeze models and their precision in lower case, as agentd does', async () => {
    const lib = (await call('#/settings', 'GET', '/voice/models')) as WireVoiceModels;
    expect(lib.current).toBe('q8_0');
    expect(lib.models.map((m) => [m.id, m.precision])).toEqual([['q8_0', 'q8_0'], ['q4_k', 'q4_k'], ['f16', 'f16']]);
  });

  it('counts a Breeze download job in bytes done so far', async () => {
    const lib = (await call('#/settings?demo=voice-breeze-job', 'GET', '/voice/models')) as WireVoiceModels;
    const total = lib.models.find((m) => m.id === lib.job!.id)!.bytes;
    expect(lib.job!.id).toBe('q8_0');
    expect(lib.job!.bytes).toBe(Math.round(0.42 * total));
  });

  it('starts a Breeze download at the bytes done so far', async () => {
    const lib = (await call('#/settings?demo=voice-breeze-none', 'POST', '/voice/models/download', { id: 'f16' })) as WireVoiceModels;
    expect(lib.job!.bytes).toBe(Math.round(0.05 * 6_279_630_784));
  });
});
