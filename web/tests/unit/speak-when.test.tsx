import { notifyManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { demoNative } from '../../src/mock/settings';
import type { ProactiveSettings, QuietRange } from '../../src/pages/settings/api';
import { ProactiveRows } from '../../src/pages/settings/groups/SpeakWhen';
import { SettingsHost } from './settingsHarness';
import type { Native } from '../../src/pages/settings/native';

// Publishes a read as soon as it is answered, so an `act` sees it.
notifyManager.setScheduler(queueMicrotask);

let native: Native;
let companion: boolean;
/** agentd's stored quiet hours, as GET /proactive/settings answers them. */
let quiet: { enabled: boolean; ranges: QuietRange[] };
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;

/** Saved config.json values and agentd's companion_mode before the page opens. */
async function start(mute: boolean, speakUp: boolean, on: boolean) {
  native = { ...native, saved: { ...native.saved, mute, speakUp, proactive: 'balanced' } };
  companion = on;
  const real = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
  request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) => {
    if (path !== '/proactive/settings') return real(method, path, body);
    if (method === 'PUT') {
      ({ companion_mode: companion = companion, quiet_enabled: quiet.enabled = quiet.enabled, quiet_ranges: quiet.ranges = quiet.ranges } = body as Partial<ProactiveSettings>);
    }
    return { status: 200, body: { companion_mode: companion, quiet_enabled: quiet.enabled, quiet_ranges: quiet.ranges } } as never;
  });
  render(<SettingsHost native={native}><ProactiveRows /></SettingsHost>);
  // The companion read lands.
  await act(async () => {});
  return screen.getByRole('radiogroup', { name: '主动交互' });
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const checked = (seg: HTMLElement) => within(seg).queryAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent);

beforeEach(async () => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  quiet = { enabled: false, ranges: [[22 * 60, 8 * 60]] };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('会不会主动找你', () => {
  it('仅响应对话 writes 主动发言 off and 主动提示 off, and leaves 角色语音输出 and the level alone', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, true, true);
    await click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    expect(save).toHaveBeenCalledWith({ speakUp: false });
    expect(save).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: false }, undefined);
    expect(checked(seg)).toEqual(['仅响应对话']);
  });
});

describe('a level and the rows under it', () => {
  it('adds, edits and deletes ranges, sending the whole list each time; the last one cannot be deleted', async () => {
    quiet.enabled = true;
    await start(false, true, true);
    expect(screen.getByRole('button', { name: '删除时段 1' }).hasAttribute('disabled')).toBe(true);
    await click(screen.getByRole('button', { name: '添加时段' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[22 * 60, 8 * 60], [12 * 60, 13 * 60]] }, undefined);
    await click(screen.getByRole('button', { name: '选择时段 2 结束' }));
    await click(within(screen.getByRole('listbox', { name: '时段 2 结束 时' })).getByRole('option', { name: '14' }));
    await click(within(screen.getByRole('listbox', { name: '时段 2 结束 分' })).getByRole('option', { name: '30' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[22 * 60, 8 * 60], [12 * 60, 14 * 60 + 30]] }, undefined);
    await click(screen.getByRole('button', { name: '删除时段 1' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[12 * 60, 14 * 60 + 30]] }, undefined);
    expect(screen.getByRole('group', { name: '时段 1 开始' }).textContent).toContain('12:00');
  });

  it('keeps an edited range when another is deleted before its save answers', async () => {
    quiet = { enabled: true, ranges: [[22 * 60, 8 * 60], [12 * 60, 13 * 60]] };
    await start(false, true, true);
    const answer = request.getMockImplementation()!;
    let release = () => {};
    let holding = true;
    request.mockImplementation((method, path, body) => {
      if (!(holding && method === 'PUT' && path === '/proactive/settings')) return answer(method, path, body);
      holding = false;
      return new Promise((done) => (release = () => done(answer(method, path, body))));
    });
    const puts = () => request.mock.calls.filter(([m, p]) => m === 'PUT' && p === '/proactive/settings').map(([, , b]) => b);
    await click(screen.getByRole('button', { name: '选择时段 1 结束' }));
    await click(within(screen.getByRole('listbox', { name: '时段 1 结束 时' })).getByRole('option', { name: '07' }));
    await click(within(screen.getByRole('listbox', { name: '时段 1 结束 分' })).getByRole('option', { name: '00' }));
    await click(screen.getByRole('button', { name: '删除时段 2' }));
    expect(puts()).toEqual([{ quiet_ranges: [[22 * 60, 7 * 60], [12 * 60, 13 * 60]] }]);
    await act(async () => release());
    await act(async () => {});
    await click(screen.getByRole('button', { name: '删除时段 2' }));
    expect(puts()).toEqual([{ quiet_ranges: [[22 * 60, 7 * 60], [12 * 60, 13 * 60]] }, { quiet_ranges: [[22 * 60, 7 * 60]] }]);
    expect(quiet.ranges).toEqual([[22 * 60, 7 * 60]]);
  });
});
