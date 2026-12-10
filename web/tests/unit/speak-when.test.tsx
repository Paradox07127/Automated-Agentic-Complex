import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import type { ProactiveSettings, QuietRange } from '../../src/pages/settings/api';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { SpeakGroup } from '../../src/pages/settings/groups/Speak';
import { useSettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';

let native: Native;
let companion: boolean;
/** agentd's stored quiet hours, as GET /proactive/settings answers them. */
let quiet: { enabled: boolean; ranges: QuietRange[] };
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;

function Harness({ children, agentdOff = false }: { children: ReactNode; agentdOff?: boolean }) {
  const model = useSettingsModel({}, { native, runtime: null });
  const ctx: SettingsCtxValue = {
    model,
    ro: false,
    agentdOff,
    hl: null,
    demo: null,
    item: null,
    caps: window.agenticComplex!.capabilities,
    native,
    runtime: null,
    runtimeChecking: false,
    recheckRuntime: async () => null,
    models: null,
    diag: diagView(null),
    blacklist: null,
    scopes: [],
    reload: () => {},
    perms: PERMISSIONS,
    recheckPerms: async () => 'denied',
    goRow: () => {},
    goPage: () => {},
  };
  return (
    <SettingsCtx.Provider value={ctx}>
      {children}
      {model.toast && <output data-testid="toast">{model.toast.message}</output>}
    </SettingsCtx.Provider>
  );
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
  const seg = screen.getByRole('radiogroup', { name: '主动交互' });
  // The companion read lands.
  await act(async () => {});
  return seg;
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
  // Staying silent altogether is 出声 off plus 只在我问时, so there is no third choice for it.
  it('offers the two choices before the 多主动 row', async () => {
    const seg = await start(false, true, true);
    expect(within(seg).getAllByRole('radio').map((r) => r.textContent)).toEqual(['仅响应对话', '自动触发']);
    const row = seg.closest('[data-row="speakWhen"]');
    const level = document.querySelector('[data-row="proactive"]');
    expect(row && level && row.compareDocumentPosition(level) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('只在我问时 writes 主动发言 off and 主动提示 off, and leaves 出声 alone', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, true, true);
    await click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    expect(save).toHaveBeenCalledWith({ speakUp: false });
    expect(save).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: false });
    expect(checked(seg)).toEqual(['仅响应对话']);
  });

  it('主动 writes 主动发言 on and 主动提示 on, and leaves 出声 alone', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, false, false);
    await click(within(seg).getByRole('radio', { name: '自动触发' }));
    expect(save).toHaveBeenCalledWith({ speakUp: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: true });
    expect(checked(seg)).toEqual(['自动触发']);
  });

  it('主动发言 on and 主动提示 on read as 主动, whatever 出声 says', async () => {
    expect(checked(await start(false, true, true))).toEqual(['自动触发']);
    cleanup();
    expect(checked(await start(true, true, true))).toEqual(['自动触发']);
  });

  it('a mix that is neither choice lights the one agentd\'s companion mode matches', async () => {
    expect(checked(await start(false, true, false))).toEqual(['仅响应对话']);
    cleanup();
    expect(checked(await start(false, false, true))).toEqual(['自动触发']);
  });

  it('a failed 主动提示 write is reported by name; the config.json writes stay', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(true, false, false, true);
    await click(within(seg).getByRole('radio', { name: '自动触发' }));
    expect(save).toHaveBeenCalledWith({ speakUp: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('toast').textContent).toContain('主动提示');
    // 主动发言 stays written while 主动提示 is still off: a mix that reads as 只在我问时, as agentd's companion mode is.
    expect(checked(seg)).toEqual(['仅响应对话']);
  });

  it('is read-only while agentd is down', async () => {
    companion = false;
    render(
      <Harness agentdOff>
        <SpeakGroup />
      </Harness>,
    );
    const seg = screen.getByRole('radiogroup', { name: '主动交互' });
    expect(within(seg).getAllByRole('radio').every((r) => (r as HTMLButtonElement).disabled)).toBe(true);
  });
});

const dependent = () => ['proactive', 'quiet_hours'].filter((id) => document.querySelector(`[data-row="${id}"]`));
/** Why 多主动 is held: its row's disabled reason while the row and its real Select are greyed. */
const locked = () => {
  const row = document.querySelector('[data-row="proactive"]');
  const select = row?.querySelector<HTMLButtonElement>('[data-stub="Select"] button[aria-haspopup]');
  return row?.getAttribute('aria-disabled') === 'true' && select?.disabled ? row.getAttribute('title') : null;
};

describe('主动 and the rows under it', () => {
  it('shows 多主动 and 免打扰时段 while 主动 is chosen; under 只在我问时 多主动 is its Select greyed, saying why', async () => {
    const seg = await start(false, true, true);
    expect(dependent()).toEqual(['proactive', 'quiet_hours']);
    expect(locked()).toBeNull();
    await click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    expect(dependent()).toEqual(['proactive']);
    expect(locked()).toBe('仅在用户主动发起对话时响应');
    await click(within(seg).getByRole('radio', { name: '自动触发' }));
    expect(dependent()).toEqual(['proactive', 'quiet_hours']);
    expect(locked()).toBeNull();
  });

  it('locks them while a mix reads as 只在我问时', async () => {
    await start(false, true, false);
    expect(dependent()).toEqual(['proactive']);
    expect(locked()).toBe('仅在用户主动发起对话时响应');
  });

  it('多主动 offers only levels that keep her speaking and writes `proactive`', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await start(false, true, true);
    await click(screen.getByRole('button', { name: '主动交互频率' }));
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['均衡', '高频▲有风险']);
    await click(options[1]!);
    expect(save).toHaveBeenCalledWith({ proactive: 'active' });
  });

  it('免打扰时段 is a switch; its ranges show only while it is on', async () => {
    await start(false, true, true);
    expect(screen.getByRole('switch', { name: '免打扰时段' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('group', { name: '时段 1 开始' })).toBeNull();
    expect(screen.queryByRole('button', { name: '添加时段' })).toBeNull();
    await click(screen.getByRole('switch', { name: '免打扰时段' }));
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { quiet_enabled: true });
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

  it('a level that keeps her from speaking does not read as 主动; choosing 主动 sets it back to 均衡', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const seg = await start(false, true, true, false, 'quiet');
    expect(checked(seg)).toEqual(['仅响应对话']);
    expect(locked()).toBe('仅在用户主动发起对话时响应');
    await click(within(seg).getByRole('radio', { name: '自动触发' }));
    expect(save).toHaveBeenCalledWith({ proactive: 'balanced' });
    expect(request).not.toHaveBeenCalledWith('PUT', '/proactive/settings', expect.anything());
    expect(checked(seg)).toEqual(['自动触发']);
    expect(dependent()).toEqual(['proactive', 'quiet_hours']);
  });
});

describe('说话 wording', () => {
  it('never says 安静, the do-not-disturb hours are 免打扰', async () => {
    await start(false, true, true);
    await click(screen.getByRole('button', { name: '主动交互频率' }));
    const attrs = [...document.querySelectorAll('[title], [aria-label]')].flatMap((el) => [el.getAttribute('title') ?? '', el.getAttribute('aria-label') ?? '']);
    expect([document.body.textContent, ...attrs].filter((s) => s?.includes('安静'))).toEqual([]);
    expect(document.querySelector('[data-row="quiet_hours"]')?.textContent).toContain('免打扰时段');
  });
});
