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
  // Staying silent altogether is 角色语音输出 off plus 仅响应对话, so there is no choice for it.
  it('offers 仅响应对话 and the two levels in one row', async () => {
    const seg = await start(false, true, true);
    expect(within(seg).getAllByRole('radio').map((r) => r.textContent)).toEqual(['仅响应对话', '均衡', '高频']);
    expect(document.querySelector('[data-row="proactive"]')).toBeNull();
  });

  it('仅响应对话 writes 主动发言 off and 主动提示 off, and leaves 角色语音输出 and the level alone', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, true, true);
    await click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    expect(save).toHaveBeenCalledWith({ speakUp: false });
    expect(save).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: false });
    expect(checked(seg)).toEqual(['仅响应对话']);
  });

  it('a level writes 主动发言 on, the level and 主动提示 on in one go', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, false, false);
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(save).toHaveBeenCalledWith({ speakUp: true, proactive: 'active' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: true });
    expect(checked(seg)).toEqual(['高频']);
  });

  it('another level while one is chosen writes only the level', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(false, true, true);
    expect(checked(seg)).toEqual(['均衡']);
    await click(within(seg).getByRole('radio', { name: '高频' }));
    expect(save).toHaveBeenCalledWith({ proactive: 'active' });
    expect(request).not.toHaveBeenCalledWith('PUT', '/proactive/settings', expect.anything());
  });

  it('a mix reads as agentd\'s companion mode says', async () => {
    expect(checked(await start(false, true, false))).toEqual(['仅响应对话']);
    cleanup();
    expect(checked(await start(false, false, true))).toEqual(['均衡']);
  });

  it('a failed 主动提示 write is reported by name; the config.json writes stay', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, false, false, true);
    await click(within(seg).getByRole('radio', { name: '均衡' }));
    expect(save).toHaveBeenCalledWith({ speakUp: true });
    expect(screen.getByTestId('toast').textContent).toContain('主动提示');
    expect(checked(seg)).toEqual(['仅响应对话']);
  });

  it('is read-only while agentd is down, and 未读到 when it was down before the first read', async () => {
    const ui = render(<Harness><SpeakGroup /></Harness>);
    await act(async () => {});
    ui.rerender(<Harness agentdOff><SpeakGroup /></Harness>);
    const seg = screen.getByRole('radiogroup', { name: '主动交互' });
    expect(within(seg).getAllByRole('radio').every((r) => (r as HTMLButtonElement).disabled)).toBe(true);
    cleanup();
    render(<Harness agentdOff><SpeakGroup /></Harness>);
    expect(screen.queryByRole('radiogroup', { name: '主动交互' })).toBeNull();
    expect(document.querySelector('[data-row="speakWhen"]')?.textContent).toContain('未读取');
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

  it('a link to 免打扰时段 lands on this row once the read failed', async () => {
    unread('failed');
    const goRow = vi.fn();
    render(
      <SettingsHost native={native} hl="quiet_hours" goRow={goRow}>
        <SpeakGroup />
      </SettingsHost>,
    );
    await act(async () => {});
    expect(goRow).toHaveBeenCalledWith('speakWhen');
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
    expect(request.mock.calls.filter(([m, p]) => m === 'PUT' && p === '/proactive/settings')).toEqual([['PUT', '/proactive/settings', { companion_mode: true }]]);
  });
});

const dependent = () => ['quiet_hours'].filter((id) => document.querySelector(`[data-row="${id}"]`));
describe('a level and the rows under it', () => {
  it('shows 免打扰时段 only while a level is chosen', async () => {
    const seg = await start(false, true, true);
    expect(dependent()).toEqual(['quiet_hours']);
    await click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    expect(dependent()).toEqual([]);
    await click(within(seg).getByRole('radio', { name: '均衡' }));
    expect(dependent()).toEqual(['quiet_hours']);
  });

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

  it('免打扰时段 is a switch; its ranges show and 添加时段 works only while it is on', async () => {
    await start(false, true, true);
    expect(screen.getByRole('switch', { name: '免打扰时段' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('group', { name: '时段 1 开始' })).toBeNull();
    expect(screen.getByRole('button', { name: '添加时段' }).getAttribute('aria-disabled')).toBe('true');
    await click(screen.getByRole('switch', { name: '免打扰时段' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_enabled: true });
    expect(screen.getByRole('button', { name: '添加时段' }).getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByRole('group', { name: '时段 1 开始' }).textContent).toContain('22:00');
    expect(screen.getByRole('group', { name: '时段 1 结束' }).textContent).toContain('08:00');
  });

  it('adds, edits and deletes ranges, sending the whole list each time; the last one cannot be deleted', async () => {
    quiet.enabled = true;
    await start(false, true, true);
    expect(screen.getByRole('button', { name: '删除时段 1' }).hasAttribute('disabled')).toBe(true);
    await click(screen.getByRole('button', { name: '添加时段' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[22 * 60, 8 * 60], [12 * 60, 13 * 60]] });
    await click(screen.getByRole('button', { name: '选择时段 2 结束' }));
    await click(within(screen.getByRole('listbox', { name: '时段 2 结束 时' })).getByRole('option', { name: '14' }));
    await click(within(screen.getByRole('listbox', { name: '时段 2 结束 分' })).getByRole('option', { name: '30' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[22 * 60, 8 * 60], [12 * 60, 14 * 60 + 30]] });
    await click(screen.getByRole('button', { name: '删除时段 1' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_ranges: [[12 * 60, 14 * 60 + 30]] });
    expect(screen.getByRole('group', { name: '时段 1 开始' }).textContent).toContain('12:00');
  });

  it('a range never takes its other end as its own end', async () => {
    quiet.enabled = true;
    await start(false, true, true);
    await click(screen.getByRole('button', { name: '选择时段 1 结束' }));
    await click(within(screen.getByRole('listbox', { name: '时段 1 结束 时' })).getByRole('option', { name: '22' }));
    await click(within(screen.getByRole('listbox', { name: '时段 1 结束 分' })).getByRole('option', { name: '00' }));
    expect(request).not.toHaveBeenCalledWith('PUT', '/proactive/settings', expect.objectContaining({ quiet_ranges: expect.anything() }));
    expect(screen.getByRole('group', { name: '时段 1 结束' }).textContent).toContain('08:00');
  });

  it('a level that keeps her from speaking reads as 仅响应对话; picking a level writes it', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(false, true, true, false, 'quiet');
    expect(checked(seg)).toEqual(['仅响应对话']);
    await click(within(seg).getByRole('radio', { name: '均衡' }));
    expect(save).toHaveBeenCalledWith({ proactive: 'balanced' });
    expect(checked(seg)).toEqual(['均衡']);
    expect(dependent()).toEqual(['quiet_hours']);
  });
});

describe('说话 wording', () => {
  it('never says 安静, the do-not-disturb hours are 免打扰', async () => {
    await start(false, true, true);
    const attrs = [...document.querySelectorAll('[title], [aria-label]')].flatMap((el) => [el.getAttribute('title') ?? '', el.getAttribute('aria-label') ?? '']);
    expect([document.body.textContent, ...attrs].filter((s) => s?.includes('安静'))).toEqual([]);
    expect(document.querySelector('[data-row="quiet_hours"]')?.textContent).toContain('免打扰时段');
  });
});
