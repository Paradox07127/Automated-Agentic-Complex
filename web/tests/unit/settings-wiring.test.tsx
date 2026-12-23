// Settings wiring: what each row sends (bridge op or agentd method, path, body) and how backend shapes show.
import { useMemo } from 'react';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireBlacklist, WireDiagConnections, WireRuntimePublic } from '../../src/domain/wire';
import i18n from '../../src/i18n';
import { PERMISSIONS, WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_DIAG_HOOKS, WIRE_TTS, WIRE_TTS_LOCAL } from '../../src/mock/fixtures';
import { DIAG_STATE } from '../../src/mock/diag';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { failure } from '../../src/pages/settings/api';
import { runtimeView } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { DataSections, ResetRow } from '../../src/pages/settings/groups/Data';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { capsOf, KeysGroup } from '../../src/pages/settings/groups/Keys';
import { keyText } from '../../src/bridge/platformText';
import { fillKeys } from '../../src/guide/engine';
import { pageRoutes } from '../../src/shell/registry';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { Band } from '../../src/pages/settings/Band';
import { ProactiveRows, VoiceRows } from '../../src/pages/settings/groups/Speak';
import { TtsSecretRows } from '../../src/pages/settings/groups/SpeakService';
import { AgentActSection } from '../../src/pages/settings/groups/WebAccess';
import { loadNative, type Native } from '../../src/pages/settings/native';
import type { WireDiagSlice, WireModelSettings, WireScope } from '../../src/pages/settings/wire';
import { setPlugins } from '../../src/shell/plugins';
import { SRowFootScope } from '../../src/ui';
import { pluginsOn, pluginsReset } from './plugins';
import { FeatureRows, InFeatures, openSteps, SettingsHost, type SettingsHostProps } from './settingsHarness';
import { FeatureList } from '../../src/pages/features/List';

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

const DIAG: WireDiagSlice = { gate: WIRE_DIAG_GATE, budget: WIRE_DIAG_BUDGET, hooks: WIRE_DIAG_HOOKS, connections: WIRE_DIAG_CONNECTIONS, mouth_voice: DIAG_STATE.mouth_voice };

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
  it('a refused save shows a fixed reason instead of a fake saved toast; the shell text goes to the console', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'app_theme: light' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Harness d={d}><GeneralGroup /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '界面主题' })).getByRole('radio', { name: '浅色' }));
    expect(screen.getByTestId('toast').textContent).toBe('未能保存「界面主题」：桌面端没有接受这次修改');
    expect(warn).toHaveBeenCalledWith('settings.save refused', 'app_theme: light');
  });

  it('a save the shell could not write for a full disk says so and what to do', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'disk_full' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Harness d={d}><GeneralGroup /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '界面主题' })).getByRole('radio', { name: '浅色' }));
    expect(screen.getByTestId('toast').textContent).toMatch(/^未能保存「界面主题」：磁盘空间不足，这次修改没有保存.*腾出一些空间后再试/);
  });

  it('asks before a destructive switch goes off, logs consent, then saves', async () => {
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><FeatureRows /></Harness>);
    await click(screen.getByRole('radio', { name: '仅应用状态' }));
    expect(save).not.toHaveBeenCalled();
    await click(within(screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' })).getByRole('button', { name: '关闭并删除' }));
    expect(consent).toHaveBeenCalledWith('wintext');
    expect(save).toHaveBeenCalledWith({ wintext: false });
  });

  it('keeps the warning of a save the running backend did not take, with no 已更改 over it', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: ['wintext'], error: undefined });
    render(<InFeatures><Harness d={d}><FeatureList /></Harness></InFeatures>);
    await click(await screen.findByRole('switch', { name: '屏幕感知' }));
    expect(screen.getByTestId('toast').textContent).toBe('已保存，读取窗口文本须重启 Agentic Complex 后生效');
    expect(screen.queryByTestId('toast-action')).toBeNull();
  });

  it('撤销 of a destructive switch turned on asks before it goes off again, and does nothing once the row changed since', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const off = { ...d, native: { ...d.native, saved: { ...d.native.saved, wintext: false } } };
    const ui = render(<Harness d={off}><FeatureRows /></Harness>);
    await click(screen.getByRole('radio', { name: '焦点内容' }));
    expect(save).toHaveBeenCalledTimes(1);
    await click(screen.getByTestId('toast-action'));
    expect(screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' })).toBeTruthy();
    expect(save).toHaveBeenCalledTimes(1);
    ui.unmount();

    // Turned off elsewhere (config.json read again) before 撤销.
    const again = render(<Harness d={off}><FeatureRows /></Harness>);
    await click(screen.getByRole('radio', { name: '焦点内容' }));
    again.rerender(<Harness d={{ ...off, native: { ...off.native, saved: { ...off.native.saved } } }}><FeatureRows /></Harness>);
    await click(screen.getByTestId('toast-action'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('toast').textContent).toBe('「读取窗口文本」已被再次修改，未执行撤销');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('the delete confirm says how many records go, from settings.previewDestructive', async () => {
    const preview = vi.spyOn(window.agenticComplex!.settings, 'previewDestructive').mockResolvedValue({ total: 214, counts: { task_understanding: 214 } });
    for (const [id, label] of [['web', '允许读取网页正文'], ['typing', '允许读取当前输入文本'], ['shot', '附带截图'], ['bgshot', '后台截图']] as const) {
      const on = { ...d, native: { ...d.native, saved: { ...d.native.saved, [id]: true } } };
      const ui = render(<Harness d={on}><FeatureRows /></Harness>);
      // 附带截图 has a row under each plug-in that uses it.
      await click(screen.getAllByRole('switch', { name: label })[0]!);
      expect(preview).toHaveBeenLastCalledWith(id);
      expect(screen.getByRole('dialog', { name: `关闭「${label}」并删除已收集的内容？` }).textContent).toMatch(/将删除共 214 条已收集的.*、屏幕观察记录和由此生成的记忆；全部日报和周报也会一并删除/);
      ui.unmount();
    }
  });

  it('a preview that fails says 条数未知 and still lets the switch go off', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'previewDestructive').mockRejectedValue({ code: 'failed', detail: 'agentd 503' });
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><FeatureRows /></Harness>);
    await click(screen.getByRole('radio', { name: '仅应用状态' }));
    const dialog = screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' });
    expect(dialog.textContent).toContain('条数未知');
    expect(dialog.textContent).not.toContain('agentd 503');
    await click(within(dialog).getByRole('button', { name: '关闭并删除' }));
    expect(save).toHaveBeenCalledWith({ wintext: false });
  });

  it('恢复默认 saves the schema defaults: every read switch ends up off', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    render(<Harness d={d}><ResetRow /></Harness>);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
    expect(consent.mock.calls.map((c) => c[0]).sort()).toEqual(['shot', 'web', 'wintext']);
    expect(save).toHaveBeenCalledWith({ wintext: false, web: false, shot: false });
    expect(screen.getByTestId('toast').textContent).toBe('已恢复默认设置');
  });
});

describe('native app actions', () => {
  it('deletes all local data after the in-app confirm card lists what goes', async () => {
    const wipe = vi.spyOn(window.agenticComplex!.settings, 'wipeLocalData');
    render(<Harness d={d}><DataSections /><FeatureRows /></Harness>);
    await click(screen.getByRole('button', { name: '删除全部' }));
    expect(wipe).not.toHaveBeenCalled();
    await click(within(screen.getByRole('dialog', { name: '确认删除所有本地数据？' })).getByRole('button', { name: '删除全部' }));
    expect(wipe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('toast').textContent).toBe('已删除所有本地数据');
  });

  it('says why deleting all local data failed and what to do next', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'wipeLocalData').mockRejectedValue({ code: 'offline', detail: 'agentd is unreachable' });
    render(<Harness d={d}><DataSections /><FeatureRows /></Harness>);
    await click(screen.getByRole('button', { name: '删除全部' }));
    await click(within(screen.getByRole('dialog', { name: '确认删除所有本地数据？' })).getByRole('button', { name: '删除全部' }));
    expect(screen.getByTestId('toast').textContent).toBe('未能删除所有本地数据：后台服务未运行。请关闭其他占用本应用数据的程序后重试；反复失败时在「关于」复制诊断信息');
  });

  it('tells a data folder that failed to open from one this app cannot open', async () => {
    const action = vi.spyOn(window.agenticComplex!.app, 'action').mockRejectedValue({ code: 'failed', detail: 'Failed to open path' });
    render(<Harness d={d}><DataSections /><FeatureRows /></Harness>);
    const open = within(document.querySelector('[data-row="datadir"]') as HTMLElement).getByRole('button', { name: '打开' });
    await click(open);
    expect(screen.getByTestId('toast').textContent).toBe('未能打开数据文件夹：未知原因。请稍后重试；反复失败时在「关于」复制诊断信息');
    action.mockRejectedValue({ code: 'not_implemented', detail: 'open_data_folder' });
    await click(open);
    expect(screen.getByTestId('toast').textContent).toBe('当前环境暂不支持打开数据文件夹');
  });
});

describe('hot keys', () => {
  it('records, checks, then saves', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockResolvedValue('⌃⌥J');
    const check = vi.spyOn(window.agenticComplex!.settings, 'validateHotkey');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const { container } = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    expect(container.querySelector('[data-row="hk_hide"]')?.textContent).toContain('⌃⌥H');
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(check).toHaveBeenCalledWith('hk_hide', '⌃⌥J');
    expect(save).toHaveBeenCalledWith({ hk_hide: '⌃⌥J' });
  });

  it('names the row a combo is taken by, and refuses an invalid combo in plain words', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockResolvedValue('⌃⌥P');
    const check = vi.spyOn(window.agenticComplex!.settings, 'validateHotkey').mockResolvedValue({ ok: false, conflictWith: '切换全局鼠标穿透' });
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const { container } = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('⌃⌥P 已被「切换全局鼠标穿透」占用，「显示或隐藏角色」保持不变');
    check.mockRejectedValue({ code: 'invalid_hotkey' });
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('⌃⌥P 不能用作快捷键：须包含 ⌃、⌥ 或 ⌘，或使用 F1–F12');
    expect(save).not.toHaveBeenCalled();
  });

  it("refuses a combo the main window's own keys use, naming that key, and saves nothing", async () => {
    const record = vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockResolvedValue('⌘F');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const mac = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    await click(within(mac.container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('⌘F 已被「搜索设置」占用，「显示或隐藏角色」保持不变');
    cleanup();
    // On Windows the main window's ⌘2 is Ctrl+2, which a recording returns as ⌃2.
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    record.mockResolvedValue('⌃2');
    const win = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    await click(within(win.container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe(`Ctrl+2 已被「${i18n.t('common:nav.chat')}」占用，「显示或隐藏角色」保持不变`);
    expect(save).not.toHaveBeenCalled();
  });

  it('on Windows offers right Ctrl or right Alt alone for 按住说话 and refuses an invalid combo in Windows words; macOS keeps its own', async () => {
    const mac = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    expect(mac.container.querySelector('[data-row="hk_ptt"]')?.textContent).toContain('仅此项支持单独使用右 ⌥');
    cleanup();
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    vi.spyOn(window.agenticComplex.settings, 'recordHotkey').mockResolvedValue('⌃⌥P');
    vi.spyOn(window.agenticComplex.settings, 'validateHotkey').mockRejectedValue({ code: 'invalid_hotkey' });
    const { container } = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    expect(container.querySelector('[data-row="hk_ptt"]')?.textContent).toContain('仅此项支持单独使用右 Ctrl（或右 Alt）');
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('Ctrl+Alt+P 不能用作快捷键：须包含 Ctrl 或 Alt，或使用 F1–F12');
  });

  it('on Windows says a combo with the Win key is refused for that key, not for a missing Ctrl or Alt', async () => {
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    vi.spyOn(window.agenticComplex.settings, 'recordHotkey').mockResolvedValue('⌃⌘K');
    vi.spyOn(window.agenticComplex.settings, 'validateHotkey').mockRejectedValue({ code: 'invalid_hotkey' });
    const { container } = render(<Harness d={d}><KeysGroup /><FeatureRows /></Harness>);
    await click(within(container.querySelector('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect(screen.getByTestId('toast').textContent).toBe('Ctrl+Win+K 不能用作快捷键：Windows 上不能用 Win 键做快捷键，换成 Ctrl 或 Alt 的组合');
  });

  // As the shell sends a refused key: none saved and its status, or the key still held and the kept status.
  const refused = (hk_ptt: string, status: string, listen: 'denied' | 'notDetermined' | 'granted') => {
    const goRow = vi.fn();
    const native = { ...d.native, saved: { ...d.native.saved, hk_ptt }, statuses: { hk_ptt: status } };
    const perms = [...PERMISSIONS, { kind: 'inputMonitoring' as const, label: '输入监控', purpose: '', state: listen, features: [] }];
    const { container } = render(<Harness d={{ ...d, native }} perms={perms} goRow={goRow}><KeysGroup /><FeatureRows /></Harness>);
    return { row: container.querySelector('[data-row="hk_ptt"]')!, goRow };
  };

  it.each([
    ['', i18n.t('settingsItems:messages.unregisteredHotkey', { keys: '右⌥' }), 'denied'],
    ['', i18n.t('settingsItems:messages.unregisteredHotkey', { keys: '右⌥' }), 'notDetermined'],
    ['⌃⌥V', i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: '右⌥', kept: '⌃⌥V' }), 'denied'],
  ] as const)('shows the status of right ⌥ for 按住说话 (saved "%s", status %s, Input Monitoring %s) as the shell words it, with no lead to a grant it does not mark', (saved, status, listen) => {
    const { row } = refused(saved, status, listen);
    expect(row.textContent).toContain(status);
    expect(row.textContent).not.toContain('右⌥ 未生效：系统没有允许本应用使用「输入监控」');
    expect(within(row as HTMLElement).queryAllByRole('button', { name: /输入监控/ })).toEqual([]);
  });

  it('leads to Input Monitoring for a status the shell marks with open_permissions, whatever its words', async () => {
    const goRow = vi.fn();
    const status = i18n.t('settingsItems:messages.hotkeyNeedsPermission', { keys: '右⌥' });
    expect(status).toBe('快捷键「右⌥」需要在系统设置里打开「输入监控」权限才能用');
    const bridge = window.agenticComplex!;
    vi.spyOn(bridge.settings, 'read').mockResolvedValueOnce({ saved: {}, statuses: { hk_ptt: status }, statusActions: { hk_ptt: ['open_permissions'] } });
    const { statuses, statusActions } = await loadNative(bridge);
    const native = { ...d.native, saved: { ...d.native.saved, hk_ptt: '' }, statuses, statusActions };
    const perms = [...PERMISSIONS, { kind: 'inputMonitoring' as const, label: '输入监控', purpose: '', state: 'denied' as const, features: [] }];
    const { container } = render(<Harness d={{ ...d, native }} perms={perms} goRow={goRow}><KeysGroup /><FeatureRows /></Harness>);
    const row = container.querySelector<HTMLElement>('[data-row="hk_ptt"]')!;
    await click(within(row).getAllByRole('button', { name: /输入监控/ })[0]!);
    expect(goRow).toHaveBeenCalledWith('inputMonitoring');
  });

  it('says on 快捷键\'s jump to 语音 that 按住说话 lacks Input Monitoring, leading to it', async () => {
    const goRow = vi.fn();
    const native = { ...d.native, saved: { ...d.native.saved, hk_ptt: '' }, statuses: { hk_ptt: '' }, statusActions: { hk_ptt: ['open_permissions'] } };
    const { container } = render(<Harness d={{ ...d, native }} goRow={goRow}><KeysGroup /></Harness>);
    const row = container.querySelector<HTMLElement>('[data-row="feature-voice"]')!;
    expect(row.textContent).toContain('右⌥ 未生效：系统没有允许本应用使用「输入监控」');
    await click(within(row).getByRole('button', { name: /输入监控/ }));
    expect(goRow).toHaveBeenCalledWith('inputMonitoring');
  });

  it('names right ⌥ in English in 按住说话\'s Input Monitoring warning, as the row below it does', async () => {
    const native = { ...d.native, saved: { ...d.native.saved, hk_ptt: '' }, statuses: { hk_ptt: '' }, statusActions: { hk_ptt: ['open_permissions'] } };
    try {
      await act(() => i18n.changeLanguage('en'));
      const { container } = render(<Harness d={{ ...d, native }}><FeatureRows /></Harness>);
      const row = container.querySelector<HTMLElement>('[data-row="hk_ptt"]')!;
      expect(row.textContent).toContain('Right ⌥ isn’t working');
      expect(row.textContent).not.toContain('右');
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('still says another app may hold a refused combo for 按住说话, which needs no Input Monitoring', () => {
    const { row } = refused('', i18n.t('settingsItems:messages.unregisteredHotkey', { keys: '⌃⌥Space' }), 'denied');
    expect(row.textContent).toContain('可能已被其他应用占用');
    expect(row.textContent).not.toContain('输入监控');
  });

  it('shows an empty hot key as 未设置, and 清除 saves "" for one', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const native = { ...d.native, saved: { ...d.native.saved, hk_look: '' } };
    const { container } = render(<Harness d={{ ...d, native }}><KeysGroup /><FeatureRows /></Harness>);
    const row = (id: string) => container.querySelector(`[data-row="${id}"]`)!;
    expect(row('hk_sel').textContent).toContain('⌃⌥S');
    expect(row('hk_look').textContent).toContain('未设置');
    expect(row('hk_look').textContent).not.toContain('⌃⌥L');
    expect(within(row('hk_look') as HTMLElement).queryByRole('button', { name: '清除' })).toBeNull();
    await click(within(row('hk_hide') as HTMLElement).getByRole('button', { name: '清除' }));
    expect(save).toHaveBeenCalledWith({ hk_hide: '' });
    expect(row('hk_hide').textContent).toContain('未设置');
  });

  it("lists each page's own key on 按键 and in the guide's text", () => {
    const { container } = render(<Harness d={d}><KeysGroup /></Harness>);
    const paged = pageRoutes.filter((r) => r.hotkey);
    expect(paged.length).toBeGreaterThan(0);
    for (const r of paged) {
      const caps = [...container.querySelectorAll(`[data-row="hk_page_${r.id}"] kbd`)].map((k) => k.textContent);
      expect(caps, r.id).toEqual(capsOf(keyText(r.hotkey!)));
      expect(fillKeys(`{key:hk_page_${r.id}}`, {}), r.id).toBe(keyText(r.hotkey!));
    }
  });

  it("names every fixed main-window key in the guide's text as 按键 shows it", () => {
    const { container } = render(<Harness d={d}><KeysGroup /></Harness>);
    const rows = [...container.querySelectorAll('#set-hk_main [data-row]')];
    expect(rows.length).toBeGreaterThan(8);
    for (const row of rows) {
      const id = row.getAttribute('data-row')!;
      expect(capsOf(fillKeys(`{key:${id}}`, {})), id).toEqual([...row.querySelectorAll('kbd')].map((k) => k.textContent));
    }
  });

  it("keeps in view a key's failed registration where the page moves descriptions to its foot line", () => {
    const failed = '快捷键「⌃⌥H」未能注册，可能已被其他应用占用，请更换';
    const native = { ...d.native, statuses: { ...d.native.statuses, hk_hide: failed } };
    render(<SRowFootScope><Harness d={{ ...d, native }}><KeysGroup /></Harness></SRowFootScope>);
    const shown = within(document.querySelector('[data-row="hk_hide"]') as HTMLElement).getByText(failed);
    expect(shown.closest('[data-tone]')?.getAttribute('data-tone')).toBe('bad');
    expect(document.getElementById('set-hk_hide-desc')?.textContent ?? '').not.toContain(failed);
  });
});

describe('角色内核 → PUT /character/runtime patches', () => {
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

  it('switches history retention through a PUT', async () => {
    render(<Harness d={d}><DataSections /><FeatureRows /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '历史记录保留时长' })).getByRole('radio', { name: '30 天' }));
    expect(sent('PUT', '/character/runtime')).toMatchObject({ history_retention: '30d' });
  });
});

describe('pi 账号与凭据', () => {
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
    render(<Harness d={d}><FeatureRows /></Harness>);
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
    render(<Harness d={d} reload={reload}><SeeGroup /><FeatureRows /></Harness>);
    expect(screen.getByText(/网站 │ icbc\.com\.cn/)).toBeTruthy();
    await click(screen.getByRole('button', { name: '移除 icbc.com.cn' }));
    expect(sent('DELETE', '/blacklist')).toEqual({ field: 'domains', value: 'icbc.com.cn' });
    fireEvent.change(screen.getByLabelText('要排除的内容'), { target: { value: '微信' } });
    await click(screen.getByRole('switch', { name: '同时删除既有记录' }));
    await click(screen.getByRole('button', { name: '添加' }));
    expect(sent('POST', '/blacklist')).toBeUndefined();
    const ask = screen.getByRole('dialog', { name: '添加「微信」并删除既有记录？' });
    expect(ask.textContent).toContain('删除后无法恢复');
    expect(ask.textContent).toContain('将删除来自这些窗口的活动、上下文、观察记录与操作时间线，连同由此生成的活动摘要、工作记录与记忆。由这些窗口和其他窗口一起生成的日总结、周总结和项目会整条删除，你改过目标的项目也一样。删除后无法恢复。');
    await click(within(ask).getByRole('button', { name: '添加并删除' }));
    expect(sent('POST', '/blacklist')).toEqual({ field: 'app_names', value: '微信', delete_existing: true });
    expect(reload).toHaveBeenLastCalledWith('purged');
    expect(screen.getByTestId('toast').textContent).toBe('已添加「微信」，并已删除相关的 4 条既有记录及其关联的活动摘要、工作记录与记忆');
    await click(screen.getByRole('button', { name: '恢复默认排除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
    expect(sent('POST', '/blacklist/defaults')).toEqual({});
  });

  it('switches to allow mode and adds and removes allow entries with list allow', async () => {
    render(<Harness d={d}><SeeGroup /><FeatureRows /></Harness>);
    await click(within(screen.getByRole('radiogroup', { name: '名单过滤模式' })).getByRole('radio', { name: '仅允许名单' }));
    expect(sent('POST', '/blacklist/mode')).toEqual({ mode: 'allow' });
    // The mock keeps the mode across tests; put it back before the next one reads it.
    await window.agenticComplex!.agentd.request('POST', '/blacklist/mode', { mode: 'deny' });
    cleanup();
    render(<Harness d={{ ...d, blacklist: { ...d.blacklist, mode: 'allow' } }}><SeeGroup /><FeatureRows /></Harness>);
    expect(screen.getByText('允许读取的应用与网站')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '恢复默认排除' })).toBeNull();
    await click(screen.getByRole('button', { name: '移除 github.com' }));
    expect(sent('DELETE', '/blacklist')).toEqual({ list: 'allow', field: 'domains', value: 'github.com' });
    fireEvent.change(screen.getByLabelText('要读取的内容'), { target: { value: 'Xcode' } });
    await click(screen.getByRole('button', { name: '添加' }));
    expect(sent('POST', '/blacklist')).toEqual({ list: 'allow', field: 'app_names', value: 'Xcode' });
    expect(screen.getByTestId('toast').textContent).toBe('已添加「Xcode」');
  });

  it('adds nothing on the Enter that confirms an input method candidate, in either list', () => {
    for (const [blacklist, label] of [[d.blacklist, '要排除的内容'], [{ ...d.blacklist, mode: 'allow' as const }, '要读取的内容']] as const) {
      render(<Harness d={{ ...d, blacklist }}><SeeGroup /><FeatureRows /></Harness>);
      const input = screen.getByLabelText(label);
      fireEvent.change(input, { target: { value: 'weixin' } });
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
      expect(sent('POST', '/blacklist'), label).toBeUndefined();
      cleanup();
    }
  });

  it('sends one add while the first is under way, by click or Enter, in either list', async () => {
    for (const [blacklist, label] of [[d.blacklist, '要排除的内容'], [{ ...d.blacklist, mode: 'allow' as const }, '要读取的内容']] as const) {
      request.mockClear();
      request.mockImplementation((method, p, body) =>
        method === 'POST' && p === '/blacklist' ? new Promise(() => {}) : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
      render(<Harness d={{ ...d, blacklist }}><SeeGroup /><FeatureRows /></Harness>);
      const input = screen.getByLabelText(label);
      fireEvent.change(input, { target: { value: 'Xcode' } });
      await click(screen.getByRole('button', { name: '添加' }));
      await click(screen.getByRole('button', { name: '添加' }));
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(request.mock.calls.filter((c) => c[0] === 'POST' && c[1] === '/blacklist'), label).toHaveLength(1);
      cleanup();
    }
  });

  it('says nothing is read in allow mode with an empty allow list', () => {
    const blacklist: WireBlacklist = { ...d.blacklist, mode: 'allow', allow: { bundle_ids: [], app_names: [], domains: [] } };
    render(<Harness d={{ ...d, blacklist }}><SeeGroup /><FeatureRows /></Harness>);
    expect(screen.getByText('当前列表为空，不会读取任何应用或网站')).toBeTruthy();
  });

  it('deletes recent records and the activity log, says how many, and drops the cached reads of them', async () => {
    const reload = vi.fn();
    render(<Harness d={d} reload={reload}><FeatureRows /></Harness>);
    await click(screen.getByRole('button', { name: '1 小时' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(request).toHaveBeenCalledWith('DELETE', '/observation?range=1h', undefined, undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已删除最近 1 小时 的屏幕观察记录（共 28 条）');
    expect(reload.mock.calls).toEqual([['purged']]);
    expect(document.querySelector('[data-row="delact"]')?.textContent).toContain('对话轮次的执行轨迹');
    await click(screen.getByRole('button', { name: '清空' }));
    const ask = screen.getByRole('dialog');
    expect(ask.textContent).toContain('将删除全部屏幕观察记录、操作时间线、活动摘要与衍生记忆，以及全部对话轮次的执行轨迹。');
    await click(within(ask).getByRole('button', { name: '清空' }));
    expect(request).toHaveBeenCalledWith('DELETE', '/attention', undefined, undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已清空活动记录 1180 条、执行轨迹 96 条');
    expect(reload.mock.calls).toEqual([['purged'], ['purged']]);
  });

  it('clears Screen Awareness records from 数据清理 while Screen Awareness is off, with the same confirms', async () => {
    setPlugins({ 'plugins.screen_awareness': false });
    render(<Harness d={d}><DataSections /></Harness>);
    expect(screen.getByRole('button', { name: '在「功能」里设置' })).toBeTruthy();
    await click(within(document.querySelector('[data-row="delrecent"]') as HTMLElement).getByRole('button', { name: '15 分钟' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(request).toHaveBeenCalledWith('DELETE', '/observation?range=15m', undefined, undefined);
    await click(within(document.querySelector('[data-row="delact"]') as HTMLElement).getByRole('button', { name: '清空' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '清空' }));
    expect(request).toHaveBeenCalledWith('DELETE', '/attention', undefined, undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已清空活动记录 1180 条、执行轨迹 96 条');
  });
});

describe('语音状态', () => {
  const withTts = (tts: WireDiagConnections['tts'], saved?: Native['saved']): Loaded => {
    const native = saved ? { ...d.native, saved: { ...d.native.saved, ...saved } } : d.native;
    return { ...d, native, diag: { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts } } };
  };
  const row = () => document.querySelector('[data-row="tts"]');

  it('reconnects an unreachable voice through POST /voice/reset and shows the state it answers', async () => {
    let answer: (r: { status: number; body: unknown }) => void = () => {};
    render(<Harness d={withTts(WIRE_TTS.unreachable)}><SpeakGroup /></Harness>);
    request.mockImplementationOnce(() => new Promise((ok) => (answer = ok as typeof answer)));
    await click(within(row() as HTMLElement).getByRole('button', { name: '重新连接' }));
    expect(request).toHaveBeenCalledWith('POST', '/voice/reset', undefined, undefined);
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

  it('beside a base model not downloaded yet, the key downloads it instead of reconnecting', async () => {
    render(<Harness d={withTts(WIRE_TTS_LOCAL.base_absent)}><SpeakGroup /></Harness>);
    expect(within(row() as HTMLElement).queryByRole('button', { name: '重新连接' })).toBeNull();
    await click(within(row() as HTMLElement).getByRole('button', { name: '下载' }));
    expect(request).toHaveBeenCalledWith('POST', '/voice/base/retry', undefined, undefined);
    expect(request).not.toHaveBeenCalledWith('POST', '/voice/reset', undefined, undefined);
  });
});

describe('联网 › 搜索服务', () => {
  const searching = (): Loaded => {
    const caps = d.runtime.capabilities as { features: Record<string, unknown> };
    return { ...d, runtime: { ...d.runtime, capabilities: { ...caps, features: { ...caps.features,
      web_access: { mode: 'search', search_via: 'agentd', fetch_via: null, backend_required: true } } } } as WireRuntimePublic };
  };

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

  it('asks before another service drops the saved key, and keeps the service when the ask is canceled', async () => {
    request.mockImplementation((method, p, body) =>
      p === '/agent/web-search'
        ? Promise.resolve({ status: 200, body: method === 'GET' ? { provider: 'brave', url: null, key_set: true } : { provider: 'tavily', url: null, key_set: false } } as never)
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={searching()}><AgentActSection /></Harness>);
    await act(async () => {});
    const choose = async () => {
      await click(within(document.querySelector('[data-row="webSearchProvider"]') as HTMLElement).getByRole('button', { name: '搜索服务' }));
      await click(within(screen.getByRole('listbox', { name: '搜索服务' })).getByRole('option', { name: /^Tavily/ }));
    };
    await choose();
    expect(sent('PUT', '/agent/web-search')).toBeUndefined();
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(sent('PUT', '/agent/web-search')).toBeUndefined();
    expect((document.querySelector('[data-row="webSearchProvider"]') as HTMLElement).textContent).toContain('Brave');
    await choose();
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
    expect(sent('PUT', '/agent/web-search')).toEqual({ provider: 'tavily' });
  });

  const puts = () => request.mock.calls.filter((c) => c[0] === 'PUT' && c[1] === '/agent/web-search').length;

  it('empties the key box after a replaced key is saved, so leaving it again saves nothing', async () => {
    request.mockImplementation((method, p, body) =>
      p === '/agent/web-search'
        ? Promise.resolve({ status: 200, body: { provider: 'brave', url: null, key_set: true } } as never)
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={searching()}><AgentActSection /></Harness>);
    await act(async () => {});
    const input = () => document.querySelector('[data-row="webSearchKey"] input') as HTMLInputElement;
    fireEvent.change(input(), { target: { value: 'BSA-new-key' } });
    await act(async () => void fireEvent.blur(input()));
    expect(sent('PUT', '/agent/web-search')).toEqual({ key: 'BSA-new-key' });
    expect(input().value).toBe('');
    await act(async () => void fireEvent.blur(input()));
    expect(puts()).toBe(1);
  });

  it('puts the saved SearXNG address back when the box is left empty, without saving', async () => {
    request.mockImplementation((method, p, body) =>
      p === '/agent/web-search'
        ? Promise.resolve({ status: 200, body: { provider: 'searxng', url: 'http://a', key_set: false } } as never)
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={searching()}><AgentActSection /></Harness>);
    await act(async () => {});
    const input = document.querySelector('[data-row="webSearchUrl"] input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    await act(async () => void fireEvent.blur(input));
    expect(input.value).toBe('http://a');
    expect(puts()).toBe(0);
  });
});

describe('登录时启动', () => {
  const info = () => document.querySelector('[data-row="login"] [role="tooltip"]')?.textContent ?? '';

  it('says it is allowed in Login Items only while the switch is on', async () => {
    render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, login: true } } }}><GeneralGroup /></Harness>);
    expect(info()).toContain('已在系统「登录项」中允许自启');
    cleanup();
    render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, login: false } } }}><GeneralGroup /></Harness>);
    expect(info()).not.toContain('已在系统「登录项」中允许自启');
  });
});

describe('角色回复用的语言', () => {
  it('sits under 通用 › 语言 with its five choices in a dropdown and saves reply_language through PUT /character/runtime', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><GeneralGroup /></Harness>);
    expect(within(screen.getByRole('region', { name: '语言' })).getByRole('button', { name: '角色回复用的语言' })).toBeTruthy();
    await click(screen.getByRole('button', { name: '角色回复用的语言' }));
    const reply = screen.getByRole('listbox', { name: '角色回复用的语言' });
    expect(within(reply).getAllByRole('option').map((o) => o.textContent)).toEqual(['跟随对话', '简体中文', 'English', '日本語', '按 AI 引擎设置']);
    expect(within(reply).getByRole('option', { name: /^跟随对话/ }).getAttribute('aria-selected')).toBe('true');
    await click(within(reply).getByRole('option', { name: /^按 AI 引擎设置/ }));
    expect(sent('PUT', '/character/runtime')).toEqual({ reply_language: 'harness' });
    expect(save).not.toHaveBeenCalled();
  });
});

describe('外部语音服务', () => {
  it('stores the token once and tests without sending it again', async () => {
    render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    const token = screen.getByLabelText('令牌', { selector: 'input' }) as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(token.value).toBe('');
    fireEvent.change(token, { target: { value: 'secret' } });
    await click(screen.getByRole('button', { name: '保存' }));
    expect(sent('POST', '/voice/token')).toEqual({ token: 'secret' });
    expect(token.value).toBe('');
    expect(screen.getByTestId('toast').textContent).not.toContain('secret');
    await click(screen.getByRole('button', { name: '测试' }));
    expect(sent('POST', '/voice/test')).toEqual({});
  });

  it('says under the test row why an unreachable address failed and what to do, beside the short tag', async () => {
    request.mockImplementation((method, p, body) =>
      method === 'POST' && p === '/voice/test'
        ? Promise.resolve({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason: 'unreachable' } })
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    const row = document.querySelector('[data-row="ttsTest"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('无法连接'));
    expect(row.textContent).toContain('这个地址没有响应。请确认服务已启动、地址填写正确，再测试');
  });

  it('drops the last test result while a new test runs', async () => {
    let tests = 0;
    request.mockImplementation((method, p, body) =>
      method === 'POST' && p === '/voice/test'
        ? tests++ === 0
          ? Promise.resolve({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason: 'unreachable' } })
          : new Promise<never>(() => {})
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    const row = document.querySelector('[data-row="ttsTest"]') as HTMLElement;
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('无法连接'));
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row.textContent).not.toContain('无法连接');
  });

  it('says under the test row what to do when the failure has no known reason, and not for a reason of its own', async () => {
    let reason = 'engine_crashed';
    request.mockImplementation((method, p, body) =>
      method === 'POST' && p === '/voice/test'
        ? Promise.resolve({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason } })
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    const row = document.querySelector('[data-row="ttsTest"]') as HTMLElement;
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('测试未通过'));
    expect(row.textContent).toContain('原因不明。请稍后再测试；仍不通过时，在「设置 › 关于 › 复制诊断信息」复制后反馈');
    reason = 'no_voice';
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row.textContent).not.toContain('原因不明');
  });

  it('on the OpenAI-compatible interface tells a missing voice, a missing key and a refused key apart', async () => {
    let reason = 'unsupported:no_openai_voice';
    request.mockImplementation((method, p, body) =>
      method === 'POST' && p === '/voice/test'
        ? Promise.resolve({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason } })
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    const noKey = { ...d, diag: { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_TTS.off, provider: 'openai-speech', reason, token_set: false } } } } as Loaded;
    render(<Harness d={noKey}><TtsSecretRows pending={false} waiting={false} service="tts_openai" /></Harness>);
    const row = document.querySelector('[data-row="ttsTest"]') as HTMLElement;
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('尚未选择音色'));
    expect(row.textContent).toContain('这个地址的服务回应了模型列表');
    expect(row.textContent).not.toContain('API Key 可用');
    reason = 'http_401';
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('未保存 API Key'));
    fireEvent.change(screen.getByLabelText('API Key', { selector: 'input' }), { target: { value: 'sk-wrong' } });
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('服务拒绝了这个 API Key'));
    expect(row.textContent).not.toContain('未保存 API Key');
    // The field is called API Key, so the tag names that, not a token.
    expect(row.querySelector('[data-stub="StatusTag"]')?.textContent).toBe('API Key 无效');
    reason = 'http_403';
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('服务拒绝了这个 API Key'));
    expect(row.textContent).not.toContain('403');
    reason = 'http_404';
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('不是 OpenAI 兼容的语音接口'));
    expect(row.textContent).not.toContain('API Key');
    reason = 'secret_store_unavailable';
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('已保存的 API Key 读不出来'));
    expect(row.textContent).not.toContain('原因未知');
  });

  it('on the OpenAI-compatible interface with a voice chosen says a 404 by its status, not as a missing /v1/models', async () => {
    request.mockImplementation((method, p, body) =>
      method === 'POST' && p === '/voice/test'
        ? Promise.resolve({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason: 'http_404' } })
        : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
    const voiced = { ...d, diag: { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_TTS.ready, provider: 'openai-speech' } } } } as Loaded;
    render(<Harness d={voiced}><TtsSecretRows pending={false} waiting={false} service="tts_openai" /></Harness>);
    const row = document.querySelector('[data-row="ttsTest"]') as HTMLElement;
    await click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(row.textContent).toContain('服务返回状态码 404'));
    expect(row.textContent).not.toContain('/v1/models');
  });

  it('drops a test reply that comes back after the voice interface in use changed', async () => {
    let reply = () => {};
    const held = new Promise<void>((r) => (reply = r));
    request.mockImplementation(async (method, p, body) => {
      if (method !== 'POST' || p !== '/voice/test') return createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body);
      await held;
      return { status: 200, body: { ok: true, first_audio_ms: 300, total_ms: 900, reason: null } } as never;
    });
    const c = d.diag.connections!;
    const ui = render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    const moved = { ...d, diag: { ...d.diag, connections: { ...c, tts: { ...c.tts, provider: c.tts.provider === 'openai-speech' ? 'gsv-api' : 'openai-speech' } } } } as Loaded;
    ui.rerender(<Harness d={moved}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    await act(async () => reply());
    expect(document.querySelector('[data-row="ttsTest"]')!.textContent).not.toContain('通过');
  });

  it('drops a test reply that comes back after another token was saved', async () => {
    let reply = () => {};
    const held = new Promise<void>((r) => (reply = r));
    request.mockImplementation(async (method, p, body) => {
      if (method !== 'POST' || p !== '/voice/test') return createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body);
      await held;
      return { status: 200, body: { ok: true, first_audio_ms: 300, total_ms: 900, reason: null } } as never;
    });
    render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    fireEvent.change(screen.getByLabelText('令牌', { selector: 'input' }), { target: { value: 'new-token' } });
    await click(screen.getByRole('button', { name: '保存' }));
    expect(sent('POST', '/voice/token')).toEqual({ token: 'new-token' });
    await act(async () => reply());
    expect(document.querySelector('[data-row="ttsTest"]')!.textContent).not.toContain('通过');
  });

  it('adds no empty block under the test row while a restart is waited for', () => {
    render(<Harness d={d}><TtsSecretRows pending={false} waiting service="tts" /></Harness>);
    const row = document.querySelector('[data-row="ttsTest"]') as HTMLElement;
    expect(row.textContent).toContain('重启后台服务后生效');
    expect(row.querySelector('[class*="extra"]')).toBeNull();
  });

  it("does not report the running interface's saved key as the one of an interface picked for after the restart", () => {
    const c = d.diag.connections!;
    render(<Harness d={{ ...d, diag: { ...d.diag, connections: { ...c, tts: { ...c.tts, token_set: true } } } }}><TtsSecretRows pending={false} waiting service="tts_openai" /></Harness>);
    expect(document.querySelector('[data-row="ttsToken"]')!.textContent).not.toContain('API Key 已保存');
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
    expect(screen.getAllByText('开启后可设置 AI 引擎、账号与模型').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-row="svc"]')?.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('region', { name: '模型' })).toBeTruthy();
    expect(state().textContent).toContain('AI 对话未开启');
    expect(within(state()).getByRole('button', { name: '前往配置' }).getAttribute('aria-disabled')).toBeNull();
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
});

describe('资料范围 with picked handles', () => {
  it('creates a scope from two picked folders and revokes by scope_id', async () => {
    const root = { handle: 'h-root', displayName: '周报' };
    const out = { handle: 'h-out', displayName: '产物' };
    vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
    render(<Harness d={d}><FeatureRows /></Harness>);
    await click(screen.getByRole('button', { name: '添加文件夹' }));
    expect(sent('POST', '/agent/scopes')).toEqual({ roots: [root], output_root: out });
    // An added folder has no expiry (agentd answers null).
    expect(screen.getByText('撤销前有效')).toBeTruthy();
    await click(screen.getByRole('button', { name: '撤销授权' }));
    // agentd's revoke stops every run and clears what the continuous observation and the memory journal hold, not only this scope's.
    const ask = screen.getByRole('dialog').textContent;
    for (const what of ['用到这个文件夹的任务与对话都将中止', '记忆整理记录中的原文引用将被清除']) expect(ask).toContain(what);
    for (const gone of ['分析上下文', '观察摘要']) expect(ask).not.toContain(gone);
    expect(ask).not.toContain('用这个范围的任务会停下');
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '撤销授权' }));
    expect(sent('POST', `/agent/scopes/${d.scopes[0]!.scope_id}/revoke`)).toEqual({});
  });

  it('lists the files a drop granted, names them in the revoke ask, and drops the pages\' reads of what the revoke cleared', async () => {
    const drop = { ...d.scopes[0]!, scope_id: 'drop-1', kind: 'drop', roots: [], files: [{ path: '/Users/me/周报/b.txt', directory: '/Users/me/周报' }], output: { path: '/x/drop-outputs/drop-1' }, expires_at: Date.now() / 1000 + 3600 };
    const reload = vi.fn();
    render(<SettingsHost native={d.native} runtime={runtimeView(d.runtime)} scopes={[drop]} reload={reload}><FeatureRows /></SettingsHost>);
    const item = screen.getByText(/b\.txt/).closest('li')!;
    expect(item.textContent).toContain('/Users/me/周报/b.txt');
    expect(item.textContent).toContain('文件');
    await click(within(item).getByRole('button', { name: '撤销授权' }));
    expect(screen.getByRole('dialog', { name: '确认撤销「b.txt」的访问授权？' })).toBeTruthy();
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '撤销授权' }));
    await waitFor(() => expect(reload).toHaveBeenCalledWith('purged'));
  });

  it('says the folder picker did not open, not that the settings service is down', async () => {
    vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockRejectedValue(Object.assign(new Error('x'), { code: 'dialog_failed' }));
    render(<Harness d={d}><FeatureRows /></Harness>);
    await click(screen.getByRole('button', { name: '添加文件夹' }));
    expect(screen.getByTestId('toast').textContent).toBe('未能打开文件夹选择窗口：未知原因。请重试；反复出现时复制诊断信息');
  });
});

describe('the page foot while the background service is out', () => {
  it('says it is starting while the shell starts it (again), and that it is not running only once the shell stopped trying', async () => {
    const app = window.agenticComplex!.app;
    const snap = await app.runtime();
    const at = (state: typeof snap.processes.agentd.state) => ({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state } } });
    let push: (s: typeof snap) => void = () => {};
    vi.spyOn(app, 'runtime').mockResolvedValue(at('starting'));
    vi.spyOn(app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    render(<Harness d={d} agentdOff><ApplyBar /></Harness>);
    expect(await screen.findByText('后台服务正在启动')).toBeTruthy();
    expect(screen.queryByText('后台服务未运行')).toBeNull();
    act(() => push(at('backoff')));
    expect(screen.getByText('后台服务未运行')).toBeTruthy();
    expect(screen.queryByText('后台服务正在启动')).toBeNull();
  });

  it('reads the restart a plug-in switch started as under way for 90 s, without the red or a restart key, then as before', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const on = { ...d, native: { ...d.native, saved: { ...d.native.saved, 'plugins.daily_brief': true } } };
    render(<Harness d={on} agentdOff init={{ pending: ['plugins.daily_brief'] }}><ApplyBar /></Harness>);
    await act(async () => {});
    expect(screen.getByText('正在重启后台服务以开启「每日简报」，通常需要几十秒')).toBeTruthy();
    expect(screen.queryByText('后台服务未运行')).toBeNull();
    expect(screen.queryByText(/后台服务重启后生效/)).toBeNull();
    expect(screen.queryByRole('button', { name: /重启后台服务/ })).toBeNull();
    act(() => void vi.advanceTimersByTime(90_000));
    expect(screen.queryByText(/正在重启后台服务以/)).toBeNull();
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('1 项在后台服务重启后生效');
    expect(screen.getByRole('button', { name: '立即重启后台服务' })).toBeTruthy();
  });

  it('says on the card of a plug-in just turned on that it is being turned on, not that it waits for a restart', async () => {
    setPlugins({ 'plugins.daily_brief': false });
    const on = { ...d, native: { ...d.native, saved: { ...d.native.saved, 'plugins.daily_brief': true } } };
    render(<InFeatures><Harness d={on} agentdOff init={{ pending: ['plugins.daily_brief'] }}><FeatureList /></Harness></InFeatures>);
    await waitFor(() => expect(document.querySelector('[data-row="plugins.daily_brief"]')).not.toBeNull());
    const card = document.querySelector<HTMLElement>('[data-row="plugins.daily_brief"]')!;
    expect(within(card).getByText('正在开启…')).toBeTruthy();
    expect(within(card).queryByText('重启后生效')).toBeNull();
    expect(within(card).queryByText('未知')).toBeNull();
  });

  it('says a plug-in turned off is being turned off while its restart runs', async () => {
    render(<Harness d={d} agentdOff init={{ pending: ['plugins.daily_brief'] }}><ApplyBar /></Harness>);
    await act(async () => {});
    expect(screen.getByText('正在重启后台服务以关闭「每日简报」，通常需要几十秒')).toBeTruthy();
  });

  it('keeps saying it is starting from a restart until the page reaches it again', async () => {
    const app = window.agenticComplex!.app;
    const snap = await app.runtime();
    const at = (state: typeof snap.processes.agentd.state) => ({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state } } });
    let push: (s: typeof snap) => void = () => {};
    vi.spyOn(app, 'runtime').mockResolvedValue(at('starting'));
    vi.spyOn(app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    const { rerender } = render(<Harness d={d} agentdOff><ApplyBar /></Harness>);
    expect(await screen.findByText('后台服务正在启动')).toBeTruthy();
    // The shell has agentd answering; the page reads it a moment later.
    act(() => push(at('running')));
    expect(screen.getByText('后台服务正在启动')).toBeTruthy();
    expect(screen.queryByText('后台服务未运行')).toBeNull();
    // Once the page reached it, a later loss is no restart.
    rerender(<Harness d={d} agentdOff={false}><ApplyBar /></Harness>);
    rerender(<Harness d={d} agentdOff><ApplyBar /></Harness>);
    expect(screen.getByText('后台服务未运行')).toBeTruthy();
  });

  it('says it is not running, with a restart key that works, when the page still cannot reach it 32 s after the shell says running', async () => {
    const app = window.agenticComplex!.app;
    const snap = await app.runtime();
    const at = (state: typeof snap.processes.agentd.state) => ({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state } } });
    let push: (s: typeof snap) => void = () => {};
    vi.spyOn(app, 'runtime').mockResolvedValue(at('starting'));
    vi.spyOn(app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    render(<Harness d={d} agentdOff><ApplyBar /></Harness>);
    expect(await screen.findByText('后台服务正在启动')).toBeTruthy();
    vi.useFakeTimers();
    try {
      act(() => push(at('running')));
      act(() => void vi.advanceTimersByTime(31_000));
      expect(screen.getByText('后台服务正在启动')).toBeTruthy();
      act(() => void vi.advanceTimersByTime(1_000));
      expect(screen.getByText('后台服务未运行')).toBeTruthy();
      expect(screen.getByRole('button', { name: '重启后台服务' }).getAttribute('aria-busy')).not.toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says a restart is under way beside the settings that wait for it, with 立即重启后台服务 at work', async () => {
    const app = window.agenticComplex!.app;
    const snap = await app.runtime();
    vi.spyOn(app, 'runtime').mockResolvedValue({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'starting' } } });
    vi.spyOn(app, 'onRuntime').mockReturnValue(() => {});
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    render(<Harness d={d} agentdOff init={{ pending: ['plugins.motion_capture'] }}><ApplyBar /></Harness>);
    await act(async () => {});
    // Past the 90 s in which a plug-in switch reads as its own restart.
    act(() => void vi.advanceTimersByTime(90_000));
    expect(screen.getByText('后台服务正在启动')).toBeTruthy();
    expect(screen.getByRole('button', { name: '立即重启后台服务' }).getAttribute('aria-busy')).toBe('true');
  });

  it('says a plug-in switch\'s restart once, not also as the background service starting', async () => {
    const app = window.agenticComplex!.app;
    const snap = await app.runtime();
    vi.spyOn(app, 'runtime').mockResolvedValue({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'starting' } } });
    vi.spyOn(app, 'onRuntime').mockReturnValue(() => {});
    render(<Harness d={d} agentdOff init={{ pending: ['plugins.daily_brief'] }}><ApplyBar /></Harness>);
    await act(async () => {});
    expect(screen.getByText('正在重启后台服务以关闭「每日简报」，通常需要几十秒')).toBeTruthy();
    expect(screen.queryByText('后台服务正在启动')).toBeNull();
    expect(screen.queryByText('后台服务未运行')).toBeNull();
  });

  it('says it is not running, and lets it be restarted, when the shell could not read its config and never starts it', async () => {
    const app = window.agenticComplex!.app;
    const snap = await app.runtime();
    let push: (s: typeof snap) => void = () => {};
    vi.spyOn(app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    render(<Harness d={d} agentdOff><ApplyBar /></Harness>);
    act(() => push({ ...snap, phase: 'config_failed', config_error: 'bad json', processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'stopped' } } }));
    expect(screen.getByText('后台服务未运行')).toBeTruthy();
    expect(screen.queryByText('后台服务正在启动')).toBeNull();
    expect(screen.getByRole('button', { name: '重启后台服务' }).getAttribute('aria-busy')).not.toBe('true');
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

  it('says ACP was applied without an agent and where to pick one', () => {
    expect(failure(new AgentdCallError(400, 'invalid_acp_agent', undefined, {}, 'x')).text).toBe(i18n.t('settings:api.reason.invalid_acp_agent'));
    expect(i18n.t('settings:api.reason.invalid_acp_agent')).toContain('ACP 智能体');
  });
});
