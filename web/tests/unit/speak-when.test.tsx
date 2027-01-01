import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { followSettings } from '../../src/data/accessReset';
import { demoNative } from '../../src/mock/settings';
import type { ProactiveSettings, QuietRange } from '../../src/pages/settings/api';
import { ProactiveRows } from '../../src/pages/settings/groups/SpeakWhen';
import { isDisabled, whyOff } from './dom';
import { SettingsHost, type SettingsHostProps } from './settingsHarness';
import type { Native } from '../../src/pages/settings/native';

// Publishes a read as soon as it is answered, so an `act` sees it.
notifyManager.setScheduler(queueMicrotask);

let native: Native;
/** agentd's stored quiet hours, as GET /proactive/settings answers them. */
let quiet: { enabled: boolean; ranges: QuietRange[] };
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;

/** Saved config.json values before the page opens. */
async function start(mute: boolean, speakUp: boolean, over: Partial<SettingsHostProps> = {}, beside: ReactNode = null) {
  native = { ...native, saved: { ...native.saved, mute, speakUp, proactive: 'balanced' } };
  const real = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
  request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) => {
    if (path !== '/proactive/settings') return real(method, path, body);
    if (method === 'PUT') {
      ({ quiet_enabled: quiet.enabled = quiet.enabled, quiet_ranges: quiet.ranges = quiet.ranges } = body as Partial<ProactiveSettings>);
    }
    return { status: 200, body: { quiet_enabled: quiet.enabled, quiet_ranges: quiet.ranges } } as never;
  });
  render(<SettingsHost native={native} {...over}>{beside}<ProactiveRows /></SettingsHost>);
  // The quiet hours read lands.
  await act(async () => {});
  return screen.getByRole('radiogroup', { name: '主动交互' });
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const checked = (seg: HTMLElement) => within(seg).queryAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent);

beforeEach(async () => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative();
  quiet = { enabled: false, ranges: [[22 * 60, 8 * 60]] };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('会不会主动找你', () => {
  it('仅响应对话 writes 主动发言 off and leaves 角色语音输出 and the level alone', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, true);
    await click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    expect(save).toHaveBeenCalledWith({ speakUp: false });
    expect(save).toHaveBeenCalledTimes(1);
    expect(checked(seg)).toEqual(['仅响应对话']);
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(save).toHaveBeenLastCalledWith({ speakUp: true, proactive: 'active' });
    expect(checked(seg)).toEqual(['高频']);
  });
});

describe('a level and the rows under it', () => {
  it('仅响应对话 keeps 免打扰时段, which also silences reminders and stops her watching', async () => {
    quiet.enabled = true;
    await start(false, false);
    await click(screen.getByRole('switch', { name: '免打扰时段' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_enabled: false }, undefined);
  });

  it('takes a link to 免打扰时段 to the row above while agentd is off and cannot say the hours', async () => {
    const goRow = vi.fn();
    await start(false, true, { hl: 'quiet_hours', agentdOff: true, goRow });
    expect(goRow).toHaveBeenCalledWith('speakWhen');
  });

  it('adds, edits and deletes ranges, sending the whole list each time; the last one cannot be deleted', async () => {
    quiet.enabled = true;
    await start(false, true);
    const last = screen.getByRole('button', { name: '删除时段 1' });
    expect([isDisabled(last), whyOff(last)]).toEqual([true, '至少留一段；不想用就关掉「免打扰时段」']);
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

  it('a double click on 删除时段 takes out one range, not the next one too', async () => {
    quiet = { enabled: true, ranges: [[60, 120], [180, 240], [300, 360]] };
    await start(false, true);
    // The first is saved between the clicks, and the next range moves under the pointer.
    for (const detail of [1, 2]) await act(async () => void fireEvent.click(screen.getByRole('button', { name: '删除时段 1' }), { detail }));
    expect(quiet.ranges).toEqual([[180, 240], [300, 360]]);
  });

  it('adds to the hours she has changed meanwhile, not to those the page opened with', async () => {
    quiet.enabled = true;
    let changed!: (ids: string[]) => void;
    const Follow = () => {
      const client = useQueryClient();
      useEffect(() => followSettings(client, (cb) => ((changed = (ids) => cb({ ids })), () => {})), [client]);
      return null;
    };
    await start(false, true, {}, <Follow />);
    quiet.ranges = [[60, 120], [180, 240]];
    await act(async () => changed(['quiet_ranges']));
    await click(screen.getByRole('button', { name: '添加时段' }));
    expect(quiet.ranges).toEqual([[60, 120], [180, 240], [12 * 60, 13 * 60]]);
  });

  it('says why no range can be added while the hours are off or full', async () => {
    await start(false, true);
    const add = () => screen.getByRole('button', { name: '添加时段' });
    expect([isDisabled(add()), whyOff(add())]).toEqual([true, '请先开启「免打扰时段」']);
    cleanup();
    quiet = { enabled: true, ranges: Array.from({ length: 8 }, (_, i): QuietRange => [i * 60, (i + 1) * 60]) };
    await start(false, true);
    expect([isDisabled(add()), whyOff(add())]).toEqual([true, '最多 8 段']);
  });

  it('keeps an edited range when another is deleted before its save answers', async () => {
    quiet = { enabled: true, ranges: [[22 * 60, 8 * 60], [12 * 60, 13 * 60]] };
    await start(false, true);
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
