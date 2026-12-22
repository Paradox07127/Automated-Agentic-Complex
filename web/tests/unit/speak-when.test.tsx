import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { demoNative } from '../../src/mock/settings';
import type { ProactiveSettings, QuietRange } from '../../src/pages/settings/api';
import { Band } from '../../src/pages/settings/Band';
import { ProactiveRows, VoiceRows } from '../../src/pages/settings/groups/Speak';
import { SettingsHost } from './settingsHarness';
import type { Native } from '../../src/pages/settings/native';

const SpeakGroup = () => (
  <>
    <Band plugin="voice">
      <VoiceRows />
    </Band>
    <ProactiveRows />
  </>
);

let native: Native;
let companion: boolean;
/** agentd's stored quiet hours, as GET /proactive/settings answers them. */
let quiet: { enabled: boolean; ranges: QuietRange[] };
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;

function Harness({ children, agentdOff }: { children: ReactNode; agentdOff?: boolean }) {
  return <SettingsHost native={native} agentdOff={agentdOff}>{children}</SettingsHost>;
}

/** Saved config.json values and agentd's companion_mode before the page opens. */
async function start(mute: boolean, speakUp: boolean, on: boolean, failCompanion = false, proactive = 'balanced') {
  native = { ...native, saved: { ...native.saved, mute, speakUp, proactive } };
  companion = on;
  const real = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
  request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) => {
    if (path !== '/proactive/settings') return real(method, path, body);
    if (method === 'PUT') {
      if (failCompanion) return { status: 503, body: { error: 'unavailable' } } as never;
      ({ companion_mode: companion = companion, quiet_enabled: quiet.enabled = quiet.enabled, quiet_ranges: quiet.ranges = quiet.ranges } = body as Partial<ProactiveSettings>);
    }
    return { status: 200, body: { companion_mode: companion, quiet_enabled: quiet.enabled, quiet_ranges: quiet.ranges } } as never;
  });
  render(
    <Harness>
      <SpeakGroup />
    </Harness>,
  );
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

  it('a level writes 主动发言 on, the level and 主动提示 on in one go', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, false, false);
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(save).toHaveBeenCalledWith({ speakUp: true, proactive: 'active' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: true }, undefined);
    expect(checked(seg)).toEqual(['高频']);
  });

  it('a failed 主动提示 write is reported by name; the config.json writes stay', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, false, false, true);
    await click(within(seg).getByRole('radio', { name: '均衡' }));
    expect(save).toHaveBeenCalledWith({ speakUp: true });
    expect(screen.getByTestId('toast').textContent).toContain('主动提示');
    expect(checked(seg)).toEqual(['仅响应对话']);
  });

  it('a level whose 主动发言 write was refused does not read as chosen, and a second click writes it again', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValueOnce({ restart: 'none', notApplied: [], error: 'refused' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seg = await start(true, false, false);
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: true }, undefined);
    expect(checked(seg)).toEqual(['仅响应对话']);
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ speakUp: true, proactive: 'active' });
    expect(checked(seg)).toEqual(['高频']);
  });

  /** agentd's GET /proactive/settings: never answered, or refused. */
  function unread(answer: 'pending' | 'failed') {
    native = { ...native, saved: { ...native.saved, speakUp: true, proactive: 'balanced' } };
    const real = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
    request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) => {
      if (path !== '/proactive/settings') return real(method, path, body);
      if (answer === 'pending') return new Promise(() => {});
      return { status: 503, body: { error: 'unavailable' } } as never;
    });
  }

  it('reads 未读到 and takes no pick until agentd answers, and when it cannot', async () => {
    for (const answer of ['pending', 'failed'] as const) {
      unread(answer);
      const save = vi.spyOn(window.agenticComplex!.settings, 'save');
      render(
        <Harness>
          <SpeakGroup />
        </Harness>,
      );
      await act(async () => {});
      expect(screen.queryByRole('radiogroup', { name: '主动交互' }), answer).toBeNull();
      expect(document.querySelector('[data-row="speakWhen"]')?.textContent, answer).toContain('未读取');
      expect(document.querySelector('[data-row="quiet_hours"]'), answer).toBeNull();
      expect(save).not.toHaveBeenCalled();
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('takes no second pick while the first is still saving', async () => {
    const seg = await start(true, false, false);
    let finish = () => {};
    const save = vi.spyOn(window.agenticComplex!.settings, 'save').mockImplementation(
      () => new Promise((done) => (finish = () => done({ restart: 'none', notApplied: [] }))),
    );
    await click(within(seg).getByRole('radio', { name: '均衡' }));
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(request.mock.calls.filter(([m, p]) => m === 'PUT' && p === '/proactive/settings')).toEqual([['PUT', '/proactive/settings', { companion_mode: true }, undefined]]);
  });
});

describe('a level and the rows under it', () => {
  it('reads 主动提示 and 免打扰时段 once agentd comes back, and not while it is off', async () => {
    request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const reads = () => request.mock.calls.filter(([m, p]) => m === 'GET' && p === '/proactive/settings').length;
    const ui = render(<Harness agentdOff><SpeakGroup /></Harness>);
    await act(async () => {});
    const off = reads();
    ui.rerender(<Harness><SpeakGroup /></Harness>);
    await act(async () => {});
    expect(reads()).toBe(off + 1);
    expect(off).toBe(0);
  });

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

  it('adds the next free hour when 12:00–13:00 is already a range, so two clicks make two different ranges', async () => {
    quiet.enabled = true;
    await start(false, true, true);
    await click(screen.getByRole('button', { name: '添加时段' }));
    await click(screen.getByRole('button', { name: '添加时段' }));
    expect(request).toHaveBeenLastCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[22 * 60, 8 * 60], [12 * 60, 13 * 60], [13 * 60, 14 * 60]] }, undefined);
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

  it.each([
    ['a double click on 删除时段 1', ['删除时段 1', '删除时段 1'], [[12 * 60, 13 * 60], [15 * 60, 16 * 60]]],
    ['删除时段 1 then 删除时段 2', ['删除时段 1', '删除时段 2'], [[12 * 60, 13 * 60], [15 * 60, 16 * 60]]],
    ['a double click on 添加时段', ['添加时段', '添加时段'], [[22 * 60, 8 * 60], [12 * 60, 13 * 60], [15 * 60, 16 * 60], [13 * 60, 14 * 60]]],
  ] as [string, string[], QuietRange[]][])('%s while the first save is out sends only the first', async (_, buttons, after) => {
    quiet = { enabled: true, ranges: [[22 * 60, 8 * 60], [12 * 60, 13 * 60], [15 * 60, 16 * 60]] };
    await start(false, true, true);
    const answer = request.getMockImplementation()!;
    const held: Array<() => void> = [];
    request.mockImplementation((method, path, body) =>
      method === 'PUT' && path === '/proactive/settings' ? new Promise((done) => held.push(() => done(answer(method, path, body)))) : answer(method, path, body),
    );
    for (const name of buttons) await click(screen.getByRole('button', { name }));
    for (let n = buttons.length; n > 0; n--) {
      await act(async () => held.splice(0).forEach((go) => go()));
      await act(async () => {});
    }
    const puts = request.mock.calls.filter(([m, p]) => m === 'PUT' && p === '/proactive/settings').map(([, , b]) => b);
    expect(puts).toEqual([{ quiet_ranges: after }]);
    expect(quiet.ranges).toEqual(after);
  });

  it('a range never takes its other end as its own end', async () => {
    quiet.enabled = true;
    await start(false, true, true);
    await click(screen.getByRole('button', { name: '选择时段 1 结束' }));
    await click(within(screen.getByRole('listbox', { name: '时段 1 结束 时' })).getByRole('option', { name: '22' }));
    const minutes = screen.getByRole('listbox', { name: '时段 1 结束 分' });
    expect(within(minutes).queryByRole('option', { name: '00' })).toBeNull();
    fireEvent.keyDown(minutes, { key: 'Escape' });
    expect(request).not.toHaveBeenCalledWith('PUT', '/proactive/settings', expect.objectContaining({ quiet_ranges: expect.anything() }), undefined);
    expect(screen.getByRole('group', { name: '时段 1 结束' }).textContent).toContain('08:00');
  });
});
