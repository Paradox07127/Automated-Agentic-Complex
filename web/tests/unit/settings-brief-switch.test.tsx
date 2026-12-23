// Turning 每日简报 on also turns on the daily report agentd holds, wherever the switch is flipped.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { runtimeView } from '../../src/pages/settings/ctx';
import { usePluginFlip } from '../../src/pages/settings/flip';
import type { Native } from '../../src/pages/settings/native';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

const piRuntime = () => runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: 'anthropic', auth_source: 'api_key' } as WireRuntimePublic);
let native: Native;

function Flip() {
  const flip = usePluginFlip();
  return <button type="button" onClick={() => void flip('daily_brief', true)}>flip</button>;
}

beforeEach(async () => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  await window.agenticComplex.settings.save({ [pluginKey('daily_brief')]: false });
  native = await demoNative(null);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

describe('每日简报 turned on', () => {
  it('waits for the backend to restart with the switch on when the running one holds no daily report yet', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const bridge = window.agenticComplex!;
      const request = bridge.agentd.request.bind(bridge.agentd);
      let restarted = false;
      const posts: unknown[] = [];
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
        if (path !== '/observation/briefs/settings') return request(method, path, body, headers);
        if (!restarted) return { status: 503, body: { error: 'observation_briefs_unavailable' }, error: { code: 'observation_briefs_unavailable' } };
        if (method === 'POST') posts.push(body);
        return { status: 200, body: { enabled: true, daily: false, weekly: true, minute: 540, timezone: 'UTC' } };
      });
      render(
        <SettingsHost native={native} runtime={piRuntime()}>
          <Flip />
        </SettingsHost>,
      );
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      restarted = true;
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(posts).toEqual([{ daily: true }]);
      expect(screen.queryByTestId('toast')?.textContent ?? '').not.toContain('未能保存');
    } finally {
      vi.useRealTimers();
    }
  });
});
