// Turning 每日简报 on also turns on the daily report agentd holds, wherever the switch is flipped; 「AI 对话」 waits for the kernel.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { runtimeView } from '../../src/pages/settings/ctx';
import { usePluginFlip } from '../../src/pages/settings/flip';
import { ActGroup, FeaturesGroup } from '../../src/pages/settings/groups/Act';
import type { Native } from '../../src/pages/settings/native';
import { pluginKey, type PluginId } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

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

function Flip({ id, on }: { id: PluginId; on: boolean }) {
  const flip = usePluginFlip();
  return (
    <button type="button" onClick={() => flip(id, on)}>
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

  it('writes nothing more when agentd already holds the daily report on', async () => {
    const calls = record(true);
    render(
      <SettingsHost native={native} runtime={piRuntime()}>
        <Flip id="daily_brief" on />
      </SettingsHost>,
    );
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    await waitFor(() => expect(calls).toContain('GET brief null'));
    expect(posts(calls)).toEqual([]);
  });

  it('turns on the daily report from the switch of a card whose 细项 is closed', async () => {
    const calls = record(false);
    render(
      <SettingsHost native={native} runtime={piRuntime()}>
        <FeaturesGroup />
      </SettingsHost>,
    );
    const card = document.querySelector('[data-row="plugins.daily_brief"]') as HTMLElement;
    await act(async () => void fireEvent.click(within(card).getByRole('switch')));
    await waitFor(() => expect(posts(calls)).toEqual(['POST brief {"daily":true}']));
  });
});

describe('「AI 对话」 while the kernel is not read', () => {
  it('saves nothing when flipped, and its switch says it has not read the settings', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <SettingsHost native={native} runtime={null}>
        <Flip id="light_ai" on={false} />
        <ActGroup />
      </SettingsHost>,
    );
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'flip' })));
    expect(save).not.toHaveBeenCalled();
    const sw = screen.getByRole('switch', { name: 'AI 对话' });
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    expect(sw.getAttribute('title')).toBe('尚未读取设置');
  });
});
