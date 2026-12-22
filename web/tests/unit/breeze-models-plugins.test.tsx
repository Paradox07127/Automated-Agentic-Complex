import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireVoiceModels } from '../../src/domain/wire';
import { demoNative } from '../../src/mock/settings';
import { useBreezeModels } from '../../src/pages/settings/groups/BreezeModels';
import { usePluginsState } from '../../src/pages/settings/featureState';
import { SettingsHost } from './settingsHarness';

// 功能 › 语音's card reads its state from GET /plugins; a Breeze model that finishes downloading changes that state.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const MODEL = { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 3.8, default: true, installed: false, current: false, source: null };
const DOWNLOADING: WireVoiceModels = { models: [MODEL], job: { id: 'j1', source: 'huggingface', fraction: 0.9, bytes: 3_200_000_000, state: 'downloading', reason: null }, current: null };
const READY: WireVoiceModels = { models: [{ ...MODEL, installed: true, current: true }], job: null, current: 'q8_0' };

function Probe() {
  useBreezeModels(true);
  usePluginsState();
  return null;
}

describe('the Breeze voice model library', () => {
  it('reads the feature states again once a download makes a model current', async () => {
    const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const real = bridge.agentd.request.bind(bridge.agentd);
    let lib = DOWNLOADING;
    const plugins = vi.fn();
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string, body?: unknown) => {
      if (path.startsWith('/voice/models')) return Promise.resolve({ status: 200, body: lib });
      if (path === '/plugins') plugins();
      return real(method, path, body);
    }) as AgenticComplexBridge['agentd']['request']);
    render(
      <SettingsHost native={await demoNative(null)} agentdOff={false} item={null} goPage={vi.fn()} recheckPerms={async () => 'denied'}>
        <Probe />
      </SettingsHost>,
    );
    await waitFor(() => expect(plugins).toHaveBeenCalledTimes(1));
    act(() => {
      lib = READY;
    });
    await waitFor(() => expect(plugins).toHaveBeenCalledTimes(2), { timeout: 3000 });
  });
});
