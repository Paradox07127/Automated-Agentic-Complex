// Turning 每日简报 on also turns on the daily report agentd holds, wherever the switch is flipped; 「AI 对话」 waits for the kernel.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { runtimeView } from '../../src/pages/settings/ctx';
import { usePluginFlip } from '../../src/pages/settings/flip';
import { FeatureList } from '../../src/pages/features/List';
import type { Native } from '../../src/pages/settings/native';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { InFeatures, SettingsHost } from './settingsHarness';
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';

const piRuntime = () => runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: 'anthropic', auth_source: 'api_key' } as WireRuntimePublic);
let native: Native;

/** Every agentd request and config.json save in the order made; GET of the brief settings answers `daily`. */
function record(daily: boolean) {
  const bridge = window.agenticComplex!;
  const calls: string[] = [];
  const request = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    if (path === '/observation/briefs/settings') {
      calls.push(`${method} brief ${JSON.stringify(body ?? null)}`);
      if (method === 'GET') return { status: 200, body: { enabled: true, daily, weekly: true, minute: 540, timezone: 'UTC' } };
    }
    return request(method, path, body, headers);
  });
  const save = bridge.settings.save.bind(bridge.settings);
  vi.spyOn(bridge.settings, 'save').mockImplementation(async (changes) => {
    calls.push(`save ${JSON.stringify(changes)}`);
    return save(changes);
  });
  return calls;
}

function Flip({ id, on, withIds, onDone }: { id: PluginId; on: boolean; withIds?: PluginId[]; onDone?: (saved: boolean) => void }) {
  const flip = usePluginFlip();
  return (
    <button type="button" onClick={() => void Promise.resolve(flip(id, on, withIds)).then(onDone)}>
      flip
    </button>
  );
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

const posts = (calls: string[]) => calls.filter((c) => c.startsWith('POST brief'));

describe('每日简报 turned on', () => {
  it('turns on the daily report after the switch is saved, with no brief rows on screen', async () => {
    const calls = record(false);
    render(
      <SettingsHost native={native} runtime={piRuntime()}>
        <Flip id="daily_brief" on />
      </SettingsHost>,
    );
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    await waitFor(() => expect(posts(calls)).toEqual(['POST brief {"daily":true}']));
    expect(calls.indexOf(`save ${JSON.stringify({ [pluginKey('daily_brief')]: true })}`)).toBeLessThan(calls.indexOf('POST brief {"daily":true}'));
  });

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
          <Flip id="daily_brief" on />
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

describe('turned on with its prerequisites', () => {
  for (const id of ['light_ai', 'voice'] as const)
    it(`saves every prerequisite with ${id}, not the first alone`, async () => {
      const calls = record(false);
      render(
        <SettingsHost native={{ ...native, saved: { ...native.saved, [pluginKey(id)]: false, [pluginKey('screen_reading')]: false } }} runtime={piRuntime()}>
          <Flip id={id} on withIds={['screen_reading']} />
        </SettingsHost>,
      );
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
      await waitFor(() => expect(calls.find((c) => c.startsWith('save'))).toBeDefined());
      const saved = JSON.parse(calls.find((c) => c.startsWith('save'))!.slice('save '.length)) as Record<string, unknown>;
      expect(saved).toMatchObject({ [pluginKey(id)]: true, [pluginKey('screen_reading')]: true });
    });

  it('tells its caller 语音 was not turned on when the save fails or the slow-voice ask is cancelled', async () => {
    const bridge = window.agenticComplex!;
    const request = bridge.agentd.request.bind(bridge.agentd);
    let slow = false;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) =>
      path.startsWith('/capabilities') ? { status: 200, body: { voice_slow: slow } } : request(method, path, body, headers),
    );
    vi.spyOn(bridge.settings, 'save').mockRejectedValue(new Error('down'));
    const done = vi.fn();
    render(
      <SettingsHost native={{ ...native, saved: { ...native.saved, [pluginKey('voice')]: false, [pluginKey('screen_reading')]: false } }} runtime={piRuntime()}>
        <Flip id="voice" on withIds={['screen_reading']} onDone={done} />
      </SettingsHost>,
    );
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    await waitFor(() => expect(done).toHaveBeenCalledWith(false));
    done.mockClear();
    slow = true;
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    const dialog = await screen.findByRole('dialog', { name: '仍要开启语音？' });
    expect(done).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '取消' })));
    await waitFor(() => expect(done).toHaveBeenCalledWith(false));
  });

  it('asks about slow voice when 语音 is turned on as another plug-in\'s prerequisite', async () => {
    const bridge = window.agenticComplex!;
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) =>
      path.startsWith('/capabilities') ? { status: 200, body: { voice_slow: true } } : request(method, path, body, headers),
    );
    const save = vi.spyOn(bridge.settings, 'save');
    render(
      <SettingsHost native={{ ...native, saved: { ...native.saved, [pluginKey('voice')]: false, [pluginKey('screen_reading')]: false } }} runtime={piRuntime()}>
        <Flip id="screen_reading" on withIds={['voice']} />
      </SettingsHost>,
    );
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    const dialog = await screen.findByRole('dialog', { name: '仍要开启语音？' });
    expect(save).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '仍然开启' })));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ [pluginKey('voice')]: true, [pluginKey('screen_reading')]: true }));
  });
});

describe('「AI 对话」 while the kernel is not read', () => {
  it('saves nothing when flipped, says so to its caller, and its switch says it has not read the settings', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const done = vi.fn();
    render(
      <InFeatures>
        <SettingsHost native={native} runtime={null}>
          <Flip id="light_ai" on={false} onDone={done} />
          <FeatureList />
        </SettingsHost>
      </InFeatures>,
    );
    await screen.findByRole('switch', { name: 'AI 对话' });
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    expect(save).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith(false);
    const sw = screen.getByRole('switch', { name: 'AI 对话' });
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    expect(sw.getAttribute('title')).toBe('尚未读取设置');
  });

  it('turns on with Pi while it is off, when agentd answers no runtime for it', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const done = vi.fn();
    render(
      <InFeatures>
        <SettingsHost native={{ ...native, saved: { ...native.saved, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false } }} runtime={null}>
          <Flip id="light_ai" on onDone={done} />
          <FeatureList />
        </SettingsHost>
      </InFeatures>,
    );
    await screen.findByRole('switch', { name: 'AI 对话' });
    expect(screen.getByRole('switch', { name: 'AI 对话' }).getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    await waitFor(() => expect(done).toHaveBeenCalledWith(true));
    expect(save).toHaveBeenCalledWith({ [pluginKey('light_ai')]: true });
  });
});
