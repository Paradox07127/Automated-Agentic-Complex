// Settings wiring: what each row sends (bridge op or agentd method, path, body) and how backend shapes show.
import { useMemo } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { VisualStateKey } from '../../src/domain/states';
import { stateVisual } from '../../src/domain/status';
import type { WireBlacklist, WireDiagConnections, WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_DIAG_HOOKS, WIRE_OBSERVATION, WIRE_TTS, WIRE_TTS_LOCAL } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { failure } from '../../src/pages/settings/api';
import { runtimeView } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { AboutGroup } from '../../src/pages/settings/groups/About';
import { DataSections, ResetRow } from '../../src/pages/settings/groups/Data';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { ActGroup } from '../../src/pages/settings/groups/Act';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { Band } from '../../src/pages/settings/Band';
import { ProactiveRows, VoiceRows } from '../../src/pages/settings/groups/Speak';
import { TtsSecretRows } from '../../src/pages/settings/groups/SpeakService';
import { AgentActSection, WebAccessSection } from '../../src/pages/settings/groups/WebAccess';
import type { Native } from '../../src/pages/settings/native';
import type { WireDiagSlice, WireModelSettings, WireScope } from '../../src/pages/settings/wire';
import { setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost, type SettingsHostProps } from './settingsHarness';

const SpeakGroup = () => (
  <>
    <Band plugin="voice">
      <VoiceRows />
    </Band>
    <ProactiveRows />
  </>
);

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

type Loaded = {
  native: Native;
  runtime: WireRuntimePublic;
  models: WireModelSettings;
  blacklist: WireBlacklist;
  scopes: WireScope[];
  diag: WireDiagSlice;
};

const DIAG: WireDiagSlice = { gate: WIRE_DIAG_GATE, budget: WIRE_DIAG_BUDGET, hooks: WIRE_DIAG_HOOKS, connections: WIRE_DIAG_CONNECTIONS, observation: WIRE_OBSERVATION };

async function load(): Promise<Loaded> {
  const get = async <T,>(p: string) => (await window.agenticComplex!.agentd.request<T>('GET', p)).body as T;
  return {
    native: await demoNative(null),
    runtime: await get<WireRuntimePublic>('/character/runtime'),
    models: await get<WireModelSettings>('/model/settings'),
    blacklist: await get<WireBlacklist>('/blacklist'),
    scopes: (await get<{ scopes: WireScope[] }>('/agent/scopes')).scopes,
    diag: DIAG,
  };
}

function Harness({ d, children, ...over }: { d: Loaded } & Omit<SettingsHostProps, 'native' | 'runtime' | 'models' | 'diag' | 'blacklist' | 'scopes'>) {
  const diag = useMemo(() => diagView(d.diag), [d.diag]);
  return (
    <SettingsHost native={d.native} runtime={runtimeView(d.runtime)} models={d.models} diag={diag} blacklist={d.blacklist} scopes={d.scopes} {...over}>
      {children}
    </SettingsHost>
  );
}

let d: Loaded;
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(async () => {
  // The restart notice is kept in localStorage across pages.
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  d = await load();
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const sent = (method: string, path: string) => request.mock.calls.find((c) => c[0] === method && c[1] === path)?.[2];
describe('native rows (settings.schema / read / save)', () => {
  it('shows the schema options and saves the option value, not the label', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><GeneralGroup /></Harness>);
    const theme = screen.getByRole('radiogroup', { name: '界面主题' });
    expect(within(theme).getAllByRole('radio').map((r) => r.textContent)).toEqual(['跟随系统', '浅色', '深色']);
    await click(within(theme).getByRole('radio', { name: '浅色' }));
    expect(save).toHaveBeenCalledWith({ appTheme: 'light' });
  });

  it('picking the option already chosen sends nothing (Seg fires onChange for it too)', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><GeneralGroup /></Harness>);
    const theme = screen.getByRole('radiogroup', { name: '界面主题' });
    const chosen = within(theme).getAllByRole('radio').find((r) => r.getAttribute('aria-checked') === 'true');
    expect(chosen?.textContent).toBe('跟随系统');
    await click(chosen!);
    expect(save).not.toHaveBeenCalled();
    expect(screen.queryByTestId('toast')).toBeNull();
    await click(within(theme).getByRole('radio', { name: '浅色' }));
    expect(save).toHaveBeenCalledWith({ appTheme: 'light' });
  });

  it('marks a restart from the schema flag only (backend yes, notification routing no)', async () => {
    render(<Harness d={d}><GeneralGroup /><ActGroup /><ApplyBar /></Harness>);
    await click(screen.getByRole('radio', { name: '完成：不提示' }));
    expect(screen.queryByRole('region', { name: '未应用的改动' })).toBeNull();
    await click(screen.getByRole('switch', { name: '外部智能体接入' }));
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('1 项在后台服务重启后生效');
  });

  it('a refused save shows a fixed reason instead of a fake saved toast; the shell text goes to the console', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'app_theme: light' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Harness d={d}><GeneralGroup /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '界面主题' })).getByRole('radio', { name: '浅色' }));
    expect(screen.getByTestId('toast').textContent).toBe('未能保存「界面主题」：桌面端没有接受这次修改');
    expect(warn).toHaveBeenCalledWith('settings.save refused', 'app_theme: light');
  });

  it('asks before a destructive switch goes off, logs consent, then saves', async () => {
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><ActGroup /></Harness>);
    await click(screen.getByRole('radio', { name: '仅应用状态' }));
    expect(save).not.toHaveBeenCalled();
    await click(within(screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' })).getByRole('button', { name: '关闭并删除' }));
    expect(consent).toHaveBeenCalledWith('wintext');
    expect(save).toHaveBeenCalledWith({ wintext: false });
  });

  it('keeps the warning of a save the running backend did not take, with no 已更改 over it', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: ['wintext'], error: undefined });
    render(<Harness d={d}><ActGroup /></Harness>);
    await click(screen.getByRole('switch', { name: '屏幕感知' }));
    expect(screen.getByTestId('toast').textContent).toBe('已保存，读取窗口文本须重启 Agentic Complex 后生效');
    expect(screen.queryByTestId('toast-action')).toBeNull();
  });

  it('撤销 of a destructive switch turned on asks before it goes off again, and does nothing once the row changed since', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const off = { ...d, native: { ...d.native, saved: { ...d.native.saved, wintext: false } } };
    const ui = render(<Harness d={off}><ActGroup /></Harness>);
    await click(screen.getByRole('radio', { name: '焦点内容' }));
    expect(save).toHaveBeenCalledTimes(1);
    await click(screen.getByTestId('toast-action'));
    expect(screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' })).toBeTruthy();
    expect(save).toHaveBeenCalledTimes(1);
    ui.unmount();

    // Turned off elsewhere (config.json read again) before 撤销.
    const again = render(<Harness d={off}><ActGroup /></Harness>);
    await click(screen.getByRole('radio', { name: '焦点内容' }));
    again.rerender(<Harness d={{ ...off, native: { ...off.native, saved: { ...off.native.saved } } }}><ActGroup /></Harness>);
    await click(screen.getByTestId('toast-action'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('toast').textContent).toBe('「读取窗口文本」已被再次修改，未执行撤销');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('the delete confirm says how many records go, from settings.previewDestructive', async () => {
    const preview = vi.spyOn(window.agenticComplex!.settings, 'previewDestructive').mockResolvedValue({ total: 214, counts: { task_understanding: 214 } });
    for (const [id, label] of [['web', '允许读取网页正文'], ['typing', '允许读取当前输入文本']] as const) {
      const on = { ...d, native: { ...d.native, saved: { ...d.native.saved, [id]: true } } };
      const ui = render(<Harness d={on}><ActGroup /></Harness>);
      await click(screen.getByRole('switch', { name: label }));
      expect(preview).toHaveBeenLastCalledWith(id);
      expect(screen.getByRole('dialog', { name: `关闭「${label}」并删除已收集的内容？` }).textContent).toContain('将删除 214 条');
      ui.unmount();
    }
  });

  it('a preview that fails says 条数未知 and still lets the switch go off', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'previewDestructive').mockRejectedValue({ code: 'failed', detail: 'agentd 503' });
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><ActGroup /></Harness>);
    await click(screen.getByRole('radio', { name: '仅应用状态' }));
    const dialog = screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' });
    expect(dialog.textContent).toContain('条数未知');
    expect(dialog.textContent).not.toContain('agentd 503');
    await click(within(dialog).getByRole('button', { name: '关闭并删除' }));
    expect(save).toHaveBeenCalledWith({ wintext: false });
  });

  it('turns 屏幕感知 on and off without a confirm (records stay)', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><ActGroup /></Harness>);
    await click(screen.getByRole('switch', { name: '屏幕感知' }));
    await click(screen.getByRole('switch', { name: '屏幕感知' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).toHaveBeenLastCalledWith({ 'plugins.screen_awareness': false });
  });

  it('恢复默认 saves the schema defaults: every read switch ends up off', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    render(<Harness d={d}><ResetRow /></Harness>);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
    expect(consent.mock.calls.map((c) => c[0]).sort()).toEqual(['web', 'wintext']);
    expect(save).toHaveBeenCalledWith({ wintext: false, web: false, shot: false });
    expect(screen.getByTestId('toast').textContent).toBe('已恢复默认设置');
  });

  it('恢复默认 says up front which reading switches go off', async () => {
    render(<Harness d={d}><ResetRow /></Harness>);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    const card = screen.getByRole('dialog').textContent;
    expect(card).toContain('将关闭：读取窗口文本、允许读取网页正文、屏幕识读时附带截图');
  });

  it('marks a restart by each row\'s schema even when the shell answers restart=backend', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'backend', notApplied: [] });
    render(<Harness d={d}><GeneralGroup /><ApplyBar /></Harness>);
    await click(screen.getByRole('radio', { name: '完成：不提示' }));
    expect(screen.queryByRole('region', { name: '未应用的改动' })).toBeNull();
  });
});

describe('native app actions', () => {
  it('deletes all local data after the in-app confirm card lists what goes', async () => {
    const wipe = vi.spyOn(window.agenticComplex!.settings, 'wipeLocalData');
    render(<Harness d={d}><DataSections /><ActGroup /></Harness>);
    await click(screen.getByRole('button', { name: '删除全部' }));
    expect(wipe).not.toHaveBeenCalled();
    await click(within(screen.getByRole('dialog', { name: '确认删除所有本地数据？' })).getByRole('button', { name: '删除全部' }));
    expect(wipe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('toast').textContent).toBe('已删除所有本地数据');
  });

  it('opens the folders in a shell without avatar or revealInFinder', async () => {
    const caps = window.agenticComplex!.capabilities as { avatar: boolean; revealInFinder: boolean };
    caps.avatar = false;
    caps.revealInFinder = false;
    try {
      const action = vi.spyOn(window.agenticComplex!.app, 'action');
      render(<Harness d={d}><GeneralGroup /><DataSections /><AboutGroup /></Harness>);
      await click(within(document.getElementById('set-datadir')!).getByRole('button', { name: /打开/ }));
      await click(within(document.getElementById('set-logdir')!).getByRole('button', { name: /打开/ }));
      expect(action.mock.calls.map((c) => c[0])).toEqual(['open_data_folder', 'reveal_logs']);
    } finally {
      caps.avatar = true;
      caps.revealInFinder = true;
    }
  });
});

describe('hot keys', () => {
  it('records, checks, then saves', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockResolvedValue('⌃⌥J');
    const check = vi.spyOn(window.agenticComplex!.settings, 'validateHotkey');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const { container } = render(<Harness d={d}><KeysGroup /><ActGroup /></Harness>);
    expect(container.querySelector('[data-row="hk_hide"]')?.textContent).toContain('⌃⌥H');
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(check).toHaveBeenCalledWith('hk_hide', '⌃⌥J');
    expect(save).toHaveBeenCalledWith({ hk_hide: '⌃⌥J' });
  });

  it('names the row a combo is taken by, and refuses an invalid combo in plain words', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockResolvedValue('⌃⌥P');
    const check = vi.spyOn(window.agenticComplex!.settings, 'validateHotkey').mockResolvedValue({ ok: false, conflictWith: '切换全局鼠标穿透' });
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const { container } = render(<Harness d={d}><KeysGroup /><ActGroup /></Harness>);
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('⌃⌥P 已被「切换全局鼠标穿透」占用，「显示或隐藏角色」保持不变');
    check.mockRejectedValue({ code: 'invalid_hotkey' });
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('⌃⌥P 不能用作快捷键：须包含 ⌃、⌥ 或 ⌘，或使用 F1–F12');
    expect(save).not.toHaveBeenCalled();
  });

  it('按一下语音输入 sits under 按住语音输入 with its line, no key until one is set, and the status of a key the system refused', async () => {
    // 语音's keys are on its card on 功能.
    const { container } = render(<Harness d={d}><ActGroup /></Harness>);
    const rows = [...container.querySelectorAll('[data-row^="hk_"]')].map((r) => r.getAttribute('data-row'));
    expect(rows.slice(0, 2)).toEqual(['hk_ptt', 'hk_talk']);
    const talk = container.querySelector('[data-row="hk_talk"]')!;
    expect(talk.textContent).toContain('点按语音输入');
    expect(talk.textContent).toContain('点按开始语音输入，说完后自动发送；录音期间再次点按立即发送，按 Esc 取消');
    expect(within(talk as HTMLElement).queryByRole('button', { name: '清除' })).toBeNull();
  });

  it('on Windows offers right Ctrl or right Alt alone for 按住说话 and refuses an invalid combo in Windows words; macOS keeps its own', async () => {
    const mac = render(<Harness d={d}><KeysGroup /><ActGroup /></Harness>);
    expect(mac.container.querySelector('[data-row="hk_ptt"]')?.textContent).toContain('仅此项支持单独使用右 ⌥');
    cleanup();
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    vi.spyOn(window.agenticComplex.settings, 'recordHotkey').mockResolvedValue('⌃⌥P');
    vi.spyOn(window.agenticComplex.settings, 'validateHotkey').mockRejectedValue({ code: 'invalid_hotkey' });
    const { container } = render(<Harness d={d}><KeysGroup /><ActGroup /></Harness>);
    expect(container.querySelector('[data-row="hk_ptt"]')?.textContent).toContain('仅此项支持单独使用右 Ctrl（或右 Alt）');
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('Ctrl+Alt+P 不能用作快捷键：须包含 Ctrl 或 Alt，或使用 F1–F12');
  });

  it('shows an empty hot key as 未设置, and 清除 saves "" for one', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const native = { ...d.native, saved: { ...d.native.saved, hk_look: '' } };
    const { container } = render(<Harness d={{ ...d, native }}><KeysGroup /><ActGroup /></Harness>);
    const row = (id: string) => container.querySelector(`[data-row="${id}"]`)!;
    expect(row('hk_sel').textContent).toContain('⌃⌥S');
    expect(row('hk_look').textContent).toContain('未设置');
    expect(row('hk_look').textContent).not.toContain('⌃⌥L');
    expect(within(row('hk_look') as HTMLElement).queryByRole('button', { name: '清除' })).toBeNull();
    await click(within(row('hk_hide') as HTMLElement).getByRole('button', { name: '清除' }));
    expect(save).toHaveBeenCalledWith({ hk_hide: '' });
    expect(row('hk_hide').textContent).toContain('未设置');
  });
});

describe('角色内核 → PUT /character/runtime patches', () => {
  it('applies the kernel and limits without sending the existing executable', async () => {
    render(<Harness d={{ ...d, runtime: { ...d.runtime, executable: '/opt/bin/codex' } }} init={{ draft: { kernel: 'pi', maxCost: 2 } }}><ApplyBar /></Harness>);
    await click(screen.getByRole('button', { name: '应用' }));
    const body = sent('PUT', '/character/runtime') as Record<string, unknown>;
    expect(body).toEqual({ backend: 'pi', runtime_source: 'bundled', max_budget_usd: 2 });
  });

  it('shows the workspace and sends a picked folder as its handle', async () => {
    const folder = { handle: 'ws-handle', displayName: 'Work' };
    const pick = vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValueOnce(folder);
    render(<Harness d={d}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    const row = document.querySelector('[data-row="workspace"]') as HTMLElement;
    expect(within(row).getByText('~/AgenticComplex')).toBeTruthy();
    await click(within(row).getByRole('button', { name: '选择' }));
    expect(pick).toHaveBeenCalledWith({ purpose: 'session_cwd' });
    expect(row.querySelector('code')?.textContent).toBe('Work');
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ workspace_dir: folder });
  });

  it('shows the backend titles, sources and the capabilities agentd reports', async () => {
    render(<Harness d={d}><KernelGroup /></Harness>);
    openSteps();
    await click(screen.getByRole('button', { name: '更换内核' }));
    const grid = screen.getByRole('grid', { name: '内核' });
    expect(within(grid).getByRole('row', { name: /Codex/ }).textContent).toContain('本机已安装');
    expect(within(grid).getByRole('row', { name: /Pi/ }).textContent).toContain('随应用内置');
    expect(screen.queryByText('内核原生会话恢复')).toBeNull();
    expect(document.querySelector('[data-row="maxCost"]')).toBeNull();
    // What the kernel can do sits folded on its card as chips, one per capability agentd reports as wired.
    await click(screen.getByRole('button', { name: /^支持能力/ }));
    expect(within(screen.getByRole('list', { name: 'Codex 支持的能力' })).getByText('内核原生执行工具')).toBeTruthy();
  });

  it('shows the cost cap as an editable row only on Pi', async () => {
    render(<Harness d={d} init={{ draft: { kernel: 'pi' } }}><KernelGroup /></Harness>);
    openSteps();
    const row = document.querySelector('[data-row="maxCost"]') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.querySelector('[data-stub="NumberField"]')).not.toBeNull();
    expect(row.querySelector('[data-stub="Stepper"]')).toBeNull();
    await click(within(row).getByRole('button', { name: '增加单次运行费用上限' }));
    expect(within(row).getByRole('button', { name: '减少单次运行费用上限' }).hasAttribute('aria-disabled')).toBe(false);
    cleanup();
    render(<Harness d={d} init={{ draft: { kernel: 'codex' } }}><KernelGroup /></Harness>);
    openSteps();
    expect(document.querySelector('[data-row="maxCost"]')).toBeNull();
  });

  it('switches history retention through a PUT', async () => {
    render(<Harness d={d}><DataSections /><ActGroup /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '历史记录保留时长' })).getByRole('radio', { name: '30 天' }));
    expect(sent('PUT', '/character/runtime')).toMatchObject({ history_retention: '30d' });
  });
});

describe('pi 账号与凭据', () => {
  it('applies the provider through POST /model/settings and tests with the real round trip', async () => {
    render(<Harness d={d} init={{ draft: { svc: 'openai' } }}><ApplyBar /></Harness>);
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'openai' });
    cleanup();
    render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(sent('POST', '/model/test')).toEqual({});
    expect(document.querySelector('[data-row="mtest"]')?.textContent).toMatch(/已连通 │ Codex │ claude-haiku-5-5 │ \d+ ms/);
  });

  it('saves and removes the API key for the provider on screen', async () => {
    render(<Harness d={{ ...d, models: { ...d.models, provider: 'anthropic' } }}><PiSections /></Harness>);
    // A saved key shows 已保存 until 替换 opens the field.
    await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '替换' }));
    fireEvent.change(document.querySelector('input[aria-label="API Key"]')!, { target: { value: 'sk-ant-0123456789' } });
    await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '保存' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'anthropic', api_key: 'sk-ant-0123456789' });
    await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '移除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
    expect(request.mock.calls.filter((c) => c[1] === '/model/settings').at(-1)?.[2]).toEqual({ provider: 'anthropic', clear_key: true });
  });

  it('uninstalls the approval hook through agentd and shows the hook state from /diag/state', async () => {
    render(<Harness d={d}><ActGroup /></Harness>);
    const claude = document.querySelector('[data-row="hooks"]')!;
    expect(claude.textContent).toContain('已安装');
    expect(document.querySelector('[data-row="hooks2"]')).toBeNull();
    await click(within(claude as HTMLElement).getByRole('button', { name: '卸载' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '卸载' }));
    expect(sent('POST', '/integrations/hooks/disconnect')).toEqual({ target: 'claude' });
  });
});

describe('隐私 and 数据 through agentd', () => {
  it('lists the blacklist and adds, removes and restores through /blacklist', async () => {
    const reload = vi.fn();
    render(<Harness d={d} reload={reload}><SeeGroup /><ActGroup /></Harness>);
    expect(screen.getByText(/网站 │ icbc\.com\.cn/)).toBeTruthy();
    await click(screen.getByRole('button', { name: '移除 icbc.com.cn' }));
    expect(sent('DELETE', '/blacklist')).toEqual({ field: 'domains', value: 'icbc.com.cn' });
    fireEvent.change(screen.getByLabelText('要排除的内容'), { target: { value: '微信' } });
    await click(screen.getByRole('switch', { name: '同时删除既有记录' }));
    await click(screen.getByRole('button', { name: '添加' }));
    expect(sent('POST', '/blacklist')).toBeUndefined();
    const ask = screen.getByRole('dialog', { name: '添加「微信」并删除既有记录？' });
    expect(ask.textContent).toContain('删除后无法恢复');
    expect(ask.textContent).toContain('将删除来自这些窗口的活动、上下文、观察记录与操作时间线，连同由此生成的活动摘要、工作记录与记忆，删除后无法恢复。');
    await click(within(ask).getByRole('button', { name: '添加并删除' }));
    expect(sent('POST', '/blacklist')).toEqual({ field: 'app_names', value: '微信', delete_existing: true });
    expect(reload).toHaveBeenLastCalledWith('purged');
    expect(screen.getByTestId('toast').textContent).toBe('已添加「微信」，并已删除相关的 4 条既有记录及其关联的活动摘要、工作记录与记忆');
    await click(screen.getByRole('button', { name: '恢复默认排除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
    expect(sent('POST', '/blacklist/defaults')).toEqual({});
  });

  it('switches to allow mode and adds and removes allow entries with list allow', async () => {
    render(<Harness d={d}><SeeGroup /><ActGroup /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '名单过滤模式' })).getByRole('radio', { name: '仅允许名单' }));
    expect(sent('POST', '/blacklist/mode')).toEqual({ mode: 'allow' });
    // The mock keeps the mode across tests; put it back before the next one reads it.
    await window.agenticComplex!.agentd.request('POST', '/blacklist/mode', { mode: 'deny' });
    cleanup();
    render(<Harness d={{ ...d, blacklist: { ...d.blacklist, mode: 'allow' } }}><SeeGroup /><ActGroup /></Harness>);
    expect(screen.getByText('允许读取的应用与网站')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '恢复默认排除' })).toBeNull();
    await click(screen.getByRole('button', { name: '移除 github.com' }));
    expect(sent('DELETE', '/blacklist')).toEqual({ list: 'allow', field: 'domains', value: 'github.com' });
    fireEvent.change(screen.getByLabelText('要读取的内容'), { target: { value: 'Xcode' } });
    await click(screen.getByRole('button', { name: '添加' }));
    expect(sent('POST', '/blacklist')).toEqual({ list: 'allow', field: 'app_names', value: 'Xcode' });
    expect(screen.getByTestId('toast').textContent).toBe('已添加「Xcode」');
  });

  it('folds the chips past the first 8 into a Fold, and lays out 3 or fewer without a toggle', async () => {
    const apps = (n: number) => Array.from({ length: n }, (_, i) => `应用${i + 1}`);
    const list = (n: number): WireBlacklist => ({ ...d.blacklist, mode: 'deny', app_names: apps(n), bundle_ids: [], domains: [], title_patterns: [] });
    render(<Harness d={{ ...d, blacklist: list(12) }}><SeeGroup /><ActGroup /></Harness>);
    expect(screen.queryByRole('button', { name: /全部 \d+ 项/ })).toBeNull();
    const fold = screen.getByRole('button', { name: /其余/ });
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(fold.textContent).toContain('4');
    expect(screen.getByText(/应用 │ 应用8/)).toBeTruthy();
    expect(screen.queryByText(/应用 │ 应用9/)).toBeNull();
    await click(fold);
    expect(screen.getByText(/应用 │ 应用12/)).toBeTruthy();
    cleanup();
    render(<Harness d={{ ...d, blacklist: list(11) }}><SeeGroup /><ActGroup /></Harness>);
    expect(screen.queryByRole('button', { name: /其余/ })).toBeNull();
    expect(screen.getByText(/应用 │ 应用11/)).toBeTruthy();
  });

  it('says nothing is read in allow mode with an empty allow list', () => {
    const blacklist: WireBlacklist = { ...d.blacklist, mode: 'allow', allow: { bundle_ids: [], app_names: [], domains: [] } };
    render(<Harness d={{ ...d, blacklist }}><SeeGroup /><ActGroup /></Harness>);
    expect(screen.getByText('当前列表为空，不会读取任何应用或网站')).toBeTruthy();
  });

  it('deletes recent records and the activity log, and says how many', async () => {
    render(<Harness d={d}><DataSections /><ActGroup /></Harness>);
    await click(screen.getByRole('button', { name: '1 小时' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(request).toHaveBeenCalledWith('DELETE', '/observation?range=1h', undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已删除最近 1 小时 的屏幕观察记录（共 28 条）');
    expect(document.querySelector('[data-row="delact"]')?.textContent).toContain('Trace 事件');
    await click(screen.getByRole('button', { name: '清空' }));
    const ask = screen.getByRole('dialog');
    expect(ask.textContent).toContain('将删除全部屏幕观察记录、操作时间线、活动摘要与衍生记忆，以及全部 Trace 事件。');
    await click(within(ask).getByRole('button', { name: '清空' }));
    expect(request).toHaveBeenCalledWith('DELETE', '/attention', undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已清空活动记录 1180 条、Trace 事件 96 条');
  });

  it('shows redactions and the voice state from /diag/state', () => {
    render(<Harness d={d}><SeeGroup /><ActGroup /><SpeakGroup /></Harness>);
    expect(document.querySelector('[data-row="mask"]')?.textContent).toContain('密钥 2 │ 邮箱 5 │ 电话 0');
    expect(document.querySelector('[data-row="tts"]')?.textContent).toContain('无法连接：连接断开');
  });

  it('shows the voice as 检测中 before any speech has ended', () => {
    const diag: WireDiagSlice = { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_DIAG_CONNECTIONS.tts, state: 'unknown' } } };
    expect(diagView(diag).voice?.state).toBe('unknown');
    render(<Harness d={{ ...d, diag }}><SpeakGroup /></Harness>);
    expect(document.querySelector('[data-row="tts"]')?.textContent).toContain('检测中');
  });
});

describe('语音状态', () => {
  const withTts = (tts: WireDiagConnections['tts'], saved?: Native['saved']): Loaded => {
    const native = saved ? { ...d.native, saved: { ...d.native.saved, ...saved } } : d.native;
    return { ...d, native, diag: { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts } } };
  };
  const row = () => document.querySelector('[data-row="tts"]');

  it('says on 语音合成 why a build with no TTS reads nothing out, without a 未接入 strip or the token row', () => {
    render(<Harness d={withTts(WIRE_TTS.off, { voiceProvider: 'gsv_remote' })}><SpeakGroup /></Harness>);
    expect(row()?.closest('[data-stub="PowerState"]')).toBeNull();
    expect(row()?.textContent).toContain('口型同步接口');
    expect(row()?.textContent).toContain('不支持：口型同步接口未填写地址');
    expect(document.querySelector('[data-row="ttsToken"]')).toBeNull();
  });

  it.each([
    ['probing', '检测中'],
    ['cold', '冷启动（首次语音合成较慢）'],
  ] as const)('shows %s as %s', (state, text) => {
    render(<Harness d={withTts(WIRE_TTS[state])}><SpeakGroup /></Harness>);
    expect(row()?.textContent).toContain(text);
  });

  it('names the provider in use on 语音状态 with its state, read only: the 语音合成 card picks it', async () => {
    const { unmount } = render(<Harness d={withTts(WIRE_TTS.ready)}><SpeakGroup /></Harness>);
    expect(row()?.textContent).toContain('口型同步接口');
    expect(row()?.textContent).toContain('就绪');
    expect(within(row() as HTMLElement).queryByRole('button')).toBeNull();
    unmount();
    render(<Harness d={withTts(WIRE_TTS.unreachable)}><SpeakGroup /></Harness>);
    expect(row()?.textContent).toContain('无法连接：连接断开');
  });

  it('names the built-in GPT-SoVITS 接口 for a character that speaks through it', () => {
    const { unmount } = render(<Harness d={withTts(WIRE_TTS_LOCAL.ready)}><SpeakGroup /></Harness>);
    expect(row()?.textContent).toContain('GPT-SoVITS 接口 │ 应用内置');
    unmount();
    render(<Harness d={withTts(WIRE_TTS_LOCAL.base_downloading)}><SpeakGroup /></Harness>);
    expect(row()?.textContent).toContain('底模下载中');
  });

  it('counts the retry seconds down on an unreachable voice', () => {
    render(<Harness d={withTts({ ...WIRE_TTS.unreachable, retry_after_s: 12 })}><SpeakGroup /></Harness>);
    expect(row()?.textContent).toContain('无法连接：连接断开 │ 12 秒后可重试');
  });

  it('reconnects an unreachable voice through POST /voice/reset and shows the state it answers', async () => {
    let answer: (r: { status: number; body: unknown }) => void = () => {};
    render(<Harness d={withTts(WIRE_TTS.unreachable)}><SpeakGroup /></Harness>);
    request.mockImplementationOnce(() => new Promise((ok) => (answer = ok as typeof answer)));
    await click(within(row() as HTMLElement).getByRole('button', { name: '重新连接' }));
    expect(request).toHaveBeenCalledWith('POST', '/voice/reset', undefined);
    expect(row()?.textContent).toContain('检测中');
    await act(async () => answer({ status: 200, body: { tts: { provider: 'remote-ws', state: 'ready', reason: null, retry_after_s: null } } }));
    expect(row()?.textContent).toContain('就绪');
    expect(within(row() as HTMLElement).queryByRole('button', { name: '重新连接' })).toBeNull();
  });

  it('toasts the reason when the reset fails and shows the voice as before', async () => {
    render(<Harness d={withTts(WIRE_TTS.cold)}><SpeakGroup /></Harness>);
    request.mockResolvedValueOnce({ status: 0, body: null, error: { code: 'offline' } } as never);
    await click(within(row() as HTMLElement).getByRole('button', { name: '重新连接' }));
    expect(screen.getByTestId('toast').textContent).toBe('重新连接语音合成失败：后台服务未运行');
    expect(row()?.textContent).toContain('冷启动（首次语音合成较慢）');
  });
});

describe('语音状态灯', () => {
  const withTts = (tts: WireDiagConnections['tts'], saved?: Native['saved']): Loaded => {
    const native = saved ? { ...d.native, saved: { ...d.native.saved, ...saved } } : d.native;
    return { ...d, native, diag: { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts } } };
  };
  const off = (reason: string): WireDiagConnections['tts'] => ({ ...WIRE_TTS.off, reason });
  const lamps = (row: string) => [...document.querySelectorAll(`[data-row="${row}"] [data-stub="StatusTag"]`)].map((l) => [l.getAttribute('data-tone'), l.textContent]);
  const tone = (k: VisualStateKey) => stateVisual(k).tone;

  it.each([
    ['a ready service', WIRE_TTS.ready, '口型同步接口'],
    ['a cold service', WIRE_TTS.cold, '口型同步接口'],
    ['a ready engine', WIRE_TTS_LOCAL.ready, 'GPT-SoVITS 接口 │ 应用内置'],
    ['a ready GPT-SoVITS 接口', { ...WIRE_TTS.ready, provider: 'gsv-api' }, 'GPT-SoVITS 接口'],
    ['a ready OpenAI 兼容接口', { ...WIRE_TTS.ready, provider: 'openai-speech' }, 'OpenAI 兼容接口'],
  ] as const)('names the provider of %s on 语音合成 with a lamp that is ok', (_what, tts, name) => {
    render(<Harness d={withTts(tts)}><SpeakGroup /></Harness>);
    expect(document.querySelector('[data-row="tts"]')?.textContent).toContain(name);
    expect(lamps('tts').map(([t]) => t)).toEqual([tone('ok')]);
  });

  it.each([
    ['a probe', WIRE_TTS.probing, 'waiting', '检测中'],
    ['the base model not downloaded', WIRE_TTS_LOCAL.base_absent, 'waiting', '底模未下载'],
    ['the base model downloading', WIRE_TTS_LOCAL.base_downloading, 'waiting', '底模下载中'],
    ['a package without a voice model', off('unsupported:no_model'), 'broken', '不支持：当前角色未包含声音模型'],
    ['a character without a voice', off('unsupported:no_voice'), 'broken', '不支持：当前角色未配置声线'],
    ['a service without an address', WIRE_TTS.off, 'broken', '不支持：口型同步接口未填写地址'],
    ['a GPT-SoVITS 接口 with no voice for her', off('unsupported:no_api_voice'), 'broken', '不支持：尚未指定 GPT-SoVITS 接口的声线'],
    ['an engine not installed', off('not_configured:gsv_cpp'), 'broken', '不支持：GPT-SoVITS 引擎未安装或文件不完整'],
    ['an unreachable service', WIRE_TTS.unreachable, 'broken', '无法连接：连接断开'],
  ] as const)('says %s once, on 语音合成', (_what, tts, state, text) => {
    render(<Harness d={withTts(tts)}><SpeakGroup /></Harness>);
    expect(lamps('tts')).toEqual([[tone(state), text]]);
    expect(lamps('mute')).toEqual([]);
  });

  it('promises no sound while the voice is muted at run time, with 开启 saved', () => {
    const muted = withTts(WIRE_TTS.ready, { mute: false });
    const diag = { ...muted.diag!, mouth_voice: { mouth: 'idle' as const, voice: null, muted: true, avatar_visible: true, character_voice: true, speech_failed: null } };
    render(<Harness d={{ ...muted, diag }}><SpeakGroup /></Harness>);
    expect(lamps('mute')).toEqual([[tone('waiting'), '当前已静音']]);
  });
});

describe('联网 › 搜索服务', () => {
  const searching = (): Loaded => {
    const caps = d.runtime.capabilities as { features: Record<string, unknown> };
    return { ...d, runtime: { ...d.runtime, capabilities: { ...caps, features: { ...caps.features,
      web_access: { mode: 'search', search_via: 'agentd', fetch_via: null, backend_required: true } } } } as WireRuntimePublic };
  };
  const reads = () => request.mock.calls.filter((c) => c[0] === 'GET' && c[1] === '/agent/web-search').length;

  it('says a failed read of the search service on its row, and 重试 reads it again', async () => {
    request.mockResolvedValueOnce({ status: 0, body: null, error: { code: 'offline' } } as never);
    render(<Harness d={searching()}><WebAccessSection /></Harness>);
    await act(async () => {});
    const row = document.querySelector('[data-row="webSearchProvider"]') as HTMLElement;
    expect(row.textContent).toContain('读取失败：后台服务未运行');
    await click(within(row).getByRole('button', { name: '重试' }));
    expect(screen.getByRole('button', { name: '搜索服务' })).toBeTruthy();
  });

  it('removes a saved key after a confirm by saving an empty key', async () => {
    request.mockImplementation((method, p, body) =>
      p === '/agent/web-search'
        ? Promise.resolve({ status: 200, body: { provider: 'brave', url: null, key_set: method === 'GET' } } as never)
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={searching()}><AgentActSection /></Harness>);
    await act(async () => {});
    const row = document.querySelector('[data-row="webSearchKey"]') as HTMLElement;
    await click(within(row).getByRole('button', { name: '移除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
    expect(sent('PUT', '/agent/web-search')).toEqual({ key: '' });
    expect(within(document.querySelector('[data-row="webSearchKey"]') as HTMLElement).queryByRole('button', { name: '移除' })).toBeNull();
  });

  it('reads the search service again once the backend is back', async () => {
    const view = render(<Harness d={searching()} agentdOff><AgentActSection /></Harness>);
    await act(async () => {});
    const before = reads();
    view.rerender(<Harness d={searching()}><AgentActSection /></Harness>);
    await act(async () => {});
    expect(reads()).toBe(before + 1);
    expect(screen.getByRole('button', { name: '搜索服务' })).toBeTruthy();
  });
});

describe('角色回复用的语言', () => {
  it('sits under 通用 › 语言 with its five choices in a dropdown and saves reply_language through PUT /character/runtime', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><GeneralGroup /></Harness>);
    expect(within(screen.getByRole('region', { name: '语言' })).getByRole('button', { name: '角色回复用的语言' })).toBeTruthy();
    await click(screen.getByRole('button', { name: '角色回复用的语言' }));
    const reply = screen.getByRole('listbox', { name: '角色回复用的语言' });
    expect(within(reply).getAllByRole('option').map((o) => o.textContent)).toEqual(['跟随对话', '简体中文', 'English', '日本語', '按内核设置']);
    expect(within(reply).getByRole('option', { name: /^跟随对话/ }).getAttribute('aria-selected')).toBe('true');
    await click(within(reply).getByRole('option', { name: /^按内核设置/ }));
    expect(sent('PUT', '/character/runtime')).toEqual({ reply_language: 'harness' });
    expect(save).not.toHaveBeenCalled();
  });
});

describe('外部语音服务', () => {
  const testRow = () => document.querySelector('[data-row="ttsTest"]');

  it.each([
    [true, '令牌已保存'],
    [false, '令牌仅保存于后台服务，不予回显'],
  ])('reads token_set %s from /diag/state as %s', (token_set, note) => {
    const tts = { ...WIRE_TTS.ready, token_set };
    render(<Harness d={{ ...d, diag: { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts } } }}><TtsSecretRows pending={false} /></Harness>);
    expect(document.querySelector('[data-row="ttsToken"]')?.textContent).toContain(note);
  });

  it('tests the token on screen against the voice in use and shows the first audio time', async () => {
    render(<Harness d={d}><TtsSecretRows pending={false} /></Harness>);
    fireEvent.change(screen.getByLabelText('令牌', { selector: 'input' }), { target: { value: ' secret ' } });
    await click(screen.getByRole('button', { name: '测试' }));
    expect(sent('POST', '/voice/test')).toEqual({ token: 'secret' });
    expect(testRow()?.textContent).toContain('通过 │ 首包延迟 320 ms');
  });

  it('leaves an empty token out of the test', async () => {
    render(<Harness d={d}><TtsSecretRows pending={false} /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(sent('POST', '/voice/test')).toEqual({});
  });

  it('leaves the token just saved to agentd once the field is empty again', async () => {
    render(<Harness d={d}><TtsSecretRows pending={false} /></Harness>);
    fireEvent.change(screen.getByLabelText('令牌', { selector: 'input' }), { target: { value: 'secret' } });
    await click(screen.getByRole('button', { name: '保存' }));
    await click(screen.getByRole('button', { name: '测试' }));
    expect(sent('POST', '/voice/test')).toEqual({});
  });

  it('reads /diag/state again after saving the token', async () => {
    const reload = vi.fn();
    render(<Harness d={d} reload={reload}><TtsSecretRows pending={false} /></Harness>);
    fireEvent.change(screen.getByLabelText('令牌', { selector: 'input' }), { target: { value: 'secret' } });
    expect(reload).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: '保存' }));
    expect(reload).toHaveBeenCalledWith('diag');
  });

  it.each([
    ['http_401', '令牌无效'],
    ['http_502', '服务返回状态码 502'],
  ])('shows the failure %s as %s', async (reason, text) => {
    render(<Harness d={d}><TtsSecretRows pending={false} /></Harness>);
    request.mockResolvedValueOnce({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason } } as never);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(testRow()?.textContent).toContain(text);
  });

  it('says the voice is not enabled when agentd has no relay', async () => {
    render(<Harness d={d}><TtsSecretRows pending={false} /></Harness>);
    request.mockResolvedValueOnce({ status: 503, body: { error: 'no_tts' }, error: { code: 'no_tts' } } as never);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(testRow()?.textContent).toContain('语音合成未启用');
  });

  it('saves the token through POST /voice/token and never reads it back', async () => {
    render(<Harness d={d}><TtsSecretRows pending={false} /></Harness>);
    const token = screen.getByLabelText('令牌', { selector: 'input' }) as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(token.value).toBe('');
    fireEvent.change(token, { target: { value: 'secret' } });
    await click(screen.getByRole('button', { name: '保存' }));
    expect(sent('POST', '/voice/token')).toEqual({ token: 'secret' });
    expect(token.value).toBe('');
    expect(screen.getByTestId('toast').textContent).toBe('令牌已保存');
  });
});

describe('AI 对话 over the AI 引擎 tab', () => {
  it('holds the account and model rows under the state of the switch and shows them disabled, with where to turn it on, while it is off', async () => {
    const { unmount } = render(<Harness d={d} init={{ draft: { kernel: 'pi' } }}><KernelGroup /></Harness>);
    openSteps();
    // The state is the steps bar's ① cell, which reports it and links to the switch in 功能.
    const state = () => document.querySelector('[data-row="aiState"]') as HTMLElement;
    expect(state().textContent).toContain('谁来回答');
    expect(screen.queryByRole('switch', { name: 'AI 对话' })).toBeNull();
    expect(document.querySelector('[data-row="svc"]')?.getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByRole('region', { name: '模型' })).toBeTruthy();
    unmount();
    setPlugins({ 'plugins.light_ai': false });
    render(<Harness d={d} init={{ draft: { kernel: 'pi' } }}><KernelGroup /></Harness>);
    openSteps();
    expect(screen.getAllByText('开启后可设置内核、账号与模型').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-row="svc"]')?.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('region', { name: '模型' })).toBeTruthy();
    expect(state().textContent).toContain('AI 对话未开启');
    expect(within(state()).getByRole('button', { name: '前往配置' }).getAttribute('aria-disabled')).toBeNull();
  });
});

describe('a row whose plug-in is off', () => {
  it('is set on 功能: 按键 keeps one jump there in its place', () => {
    setPlugins({ 'plugins.screen_reading': false });
    render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, 'plugins.screen_reading': false } } }}><KeysGroup /></Harness>);
    expect(document.querySelector('[data-row="hk_look"]')).toBeNull();
    expect(document.querySelector('[data-row="feature-screen_reading"]')!.textContent).toContain('屏幕识读的快捷键');
  });
});

describe('功能 bands without rows of their own', () => {
  it('draws no folded line for 动作生成 and 动作捕捉 while they are off', () => {
    setPlugins({ 'plugins.motion_generation': false, 'plugins.motion_capture': false });
    render(<Harness d={d}><ActGroup /></Harness>);
    expect(document.body.textContent).not.toMatch(/开启后可设置：(动作|动捕)/);
  });
});

describe('内核 card on plugin_off', () => {
  const offWith = (light: boolean): Loaded => ({
    ...d,
    // 电脑操作 on, so the card's only 前往开启 is its reason's.
    native: { ...d.native, saved: { ...d.native.saved, 'plugins.light_ai': light, 'plugins.computer_use': true } },
    runtime: { ...d.runtime, backend: 'pi', ready: false, error: 'plugin_off' },
  });

  it('says the AI switch is off and leads to it while it is saved off', async () => {
    const goRow = vi.fn();
    render(<Harness d={offWith(false)} goRow={goRow}><KernelGroup /></Harness>);
    openSteps();
    const card = document.querySelector('[data-row="kcur"]') as HTMLElement;
    expect(card.textContent).toContain('「AI 对话」已关闭，在「功能」开启');
    expect(card.textContent).not.toContain('需重启后台服务后生效');
    await click(within(card).getByRole('button', { name: '前往开启' }));
    expect(goRow).toHaveBeenCalledWith('plugins.light_ai');
  });

  it('names the off switch, not a restart, when 重新检测 finds plugin_off while it is saved off', async () => {
    render(<Harness d={offWith(false)}><KernelGroup /></Harness>);
    openSteps();
    const card = document.querySelector('[data-row="kcur"]') as HTMLElement;
    await click(within(card).getByRole('button', { name: '重新检测' }));
    const toast = screen.getByTestId('toast').textContent;
    expect(toast).toContain('「AI 对话」已关闭，在「功能」开启');
    expect(toast).not.toContain('需重启后台服务后生效');
  });

  it('says a restart is due while the switch is saved on', () => {
    render(<Harness d={offWith(true)}><KernelGroup /></Harness>);
    openSteps();
    const card = document.querySelector('[data-row="kcur"]') as HTMLElement;
    expect(card.textContent).toContain('需重启后台服务后生效');
    expect(within(card).queryByRole('button', { name: '前往开启' })).toBeNull();
  });
});

describe('model lists that fail to read', () => {
  const failing = (path: string) => request.mockImplementation((method, p, body) =>
    p.startsWith(path) ? Promise.resolve({ status: 0, body: null, error: { code: 'offline' } } as never) : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));

  it('says on 主会话模型 why its list is missing', async () => {
    failing('/character/models');
    render(<Harness d={d} init={{ draft: { kernel: 'codex' } }}><KernelGroup /></Harness>);
    openSteps();
    await act(async () => {});
    expect(document.querySelector('[data-row="mainModel"]')?.textContent).toContain('未能获取模型列表：后台服务未运行');
  });

  it('says on Pi 的模型 why its list is missing', async () => {
    failing('/model/catalog');
    render(<Harness d={d} init={{ draft: { kernel: 'pi' } }}><KernelGroup /></Harness>);
    openSteps();
    await act(async () => {});
    expect(document.querySelector('[data-row="chatModel"]')?.textContent).toContain('未能获取模型列表：后台服务未运行');
  });
});

describe('agentd rows before their settings are read', () => {
  it('disables 角色回复用的语言 and 历史记录保留时长 and says they are not read yet', () => {
    render(<SettingsHost native={d.native} models={d.models}><GeneralGroup /><DataSections /></SettingsHost>);
    expect(screen.queryByRole('button', { name: '角色回复用的语言' })).toBeNull();
    expect(document.querySelector('[data-row="replyLang"] [title="角色回复用的语言：尚未读取后台设置"]')).not.toBeNull();
    expect(screen.queryByRole('radiogroup', { name: '历史记录保留时长' })).toBeNull();
    expect(document.querySelector('[data-row="archive"] [title="历史记录保留时长：尚未读取后台设置"]')).not.toBeNull();
  });

  it('names the AI switch as the cause while both of its plug-ins are off', () => {
    setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
    render(<SettingsHost native={d.native} models={d.models}><GeneralGroup /></SettingsHost>);
    expect(document.querySelector('[data-row="replyLang"] [title="「AI 对话」已关闭，在「功能」开启"]')).not.toBeNull();
  });
});

describe('资料范围 with picked handles', () => {
  it('creates a scope from two picked folders and revokes by scope_id', async () => {
    const root = { handle: 'h-root', displayName: '周报' };
    const out = { handle: 'h-out', displayName: '产物' };
    vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
    // With a shell bridge the page reads the real clock; keep the fixture scope unexpired.
    d.scopes = d.scopes.map((x) => ({ ...x, expires_at: Date.now() / 1000 + 3600 }));
    render(<Harness d={d}><ActGroup /></Harness>);
    await click(screen.getByRole('button', { name: '添加文件夹' }));
    expect(sent('POST', '/agent/scopes')).toEqual({ roots: [root], output_root: out });
    await click(screen.getByRole('button', { name: '撤销授权' }));
    // agentd's revoke stops every run and clears what the continuous observation and the memory journal hold, not only this scope's.
    const ask = screen.getByRole('dialog').textContent;
    for (const what of ['所有运行中的任务与对话都将中止', '持续观察记录的分析上下文与摘要将被清空', '每日简报中的观察摘要将被清空', '记忆整理记录中的原文引用将被清除']) expect(ask).toContain(what);
    expect(ask).not.toContain('用这个范围的任务会停下');
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '撤销授权' }));
    expect(sent('POST', `/agent/scopes/${d.scopes[0]!.scope_id}/revoke`)).toEqual({});
  });
});

describe('errors', () => {
  it('reads offline as disconnected and a conflict code as changed elsewhere, never raw codes', () => {
    expect(failure(new AgentdCallError(0, 'offline', undefined, null, 'x')).text).toBe('后台服务未运行');
    expect(failure(new AgentdCallError(409, 'version_conflict', undefined, {}, 'x'))).toEqual({ text: '已在其他位置更新', reason: '已在其他位置更新', conflict: true });
    expect(failure(new AgentdCallError(400, 'some_new_code', undefined, {}, 'x')).text).toBe('后台服务未接受此项修改');
  });

  it('puts the service own cause, untranslated, on the line after the reason', () => {
    const cause = 'GET http://127.0.0.1:3425/v1/models -> HTTP 502: {"error":"upstream models route failed"}';
    expect(failure(new AgentdCallError(400, 'model_list_unavailable', cause, {}, 'x'))).toEqual({
      text: `当前模型服务未提供可用模型列表，请手动填写模型 ID\n${cause}`,
      reason: '当前模型服务未提供可用模型列表，请手动填写模型 ID',
      conflict: false,
    });
    expect(failure(new AgentdCallError(400, 'llm_service_off', undefined, {}, 'x')).text).toBe('尚未填写自建模型接口（兼容 API）的服务地址');
  });
});
