import type { ReactNode } from 'react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeService } from '../../src/bridge/runtimeSnapshot';
import type { ServiceId, ServiceRecord } from '../../src/bridge/services';
import type { WireDiagSlice } from '../../src/pages/settings/wire';
import { WIRE_DIAG_CONNECTIONS, WIRE_TTS, WIRE_TTS_LOCAL } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { diagView } from '../../src/pages/settings/diag';
import { LeaveGuard } from '../../src/pages/settings/LeaveGuard';
import type { Native } from '../../src/pages/settings/native';
import { ServicesGroup, type ServicesGroupProps } from '../../src/pages/settings/groups/Services';
import { ComponentsSection, useComponents } from '../../src/pages/settings/groups/Components';
import { ServiceCards, useServices } from '../../src/pages/settings/groups/ServicesData';
import { joinCommand, splitCommand } from '../../src/pages/settings/servicesDraft';
import { setDevMode } from '../../src/shell/devMode';
import type { Go } from '../../src/shell/nav';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

// findBy*/waitFor give up after 1 s by default, which a loaded gate machine can exceed between a click and its render.
configure({ asyncUtilTimeout: 3000 });

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  // A voice interface switched in one test waits for a restart in the next one's page otherwise.
  localStorage.removeItem('ef.settings.pendingRestart');
  agentdOff = false;
  item = null;
});

let native: Native;
let goPage: Mock<Go>;
let diag: WireDiagSlice | null;
let agentdOff = false;
/** The row a link landed on: 自建模型接口 shows its card then, though Pi does not run on a 兼容 API here. */
let item: string | null = null;

function Harness({ children }: { children: ReactNode }) {
  return (
    <SettingsHost native={native} agentdOff={agentdOff} item={item} diag={diagView(diag)} goPage={goPage} recheckPerms={async () => 'denied'}>
      {children}
      <ApplyBar />
    </SettingsHost>
  );
}

const OFF: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
const LLM = '自建模型接口（兼容 API）';

const MIXED: Record<ServiceId, ServiceRecord> = {
  tts: { ...OFF, mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '/srv/tts/ensure.sh' },
  motion: { ...OFF, mode: 'local', url: 'http://127.0.0.1:7860', command: ['python3', '-m', 'motion.serve', '--name', 'my model'], cwd: '/Users/me/motion' },
  mocap: OFF,
  llm: { ...OFF, mode: 'url', url: 'http://10.0.0.5:8000/v1' },
  tts_api: { ...OFF, url: 'http://127.0.0.1:9880' },
  tts_openai: OFF, tts_breeze: OFF,
};
const MIXED_RT: Record<ServiceId, RuntimeService | null> = {
  tts: { mode: 'ssh', state: { kind: 'running' }, pid: 4321, detail: null, reachable: null },
  motion: { mode: 'local', state: { kind: 'failed', reason: '进程退出，代码 1' }, pid: null, detail: null, reachable: null },
  mocap: null,
  llm: { mode: 'url', state: null, pid: null, detail: null, reachable: null },
  tts_api: null,
  tts_openai: null, tts_breeze: null,
};
const NONE: Record<ServiceId, RuntimeService | null> = { tts: null, tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };
const ALL_OFF: Record<ServiceId, ServiceRecord> = { tts: OFF, tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const ALL = ['tts', 'motion', 'mocap', 'llm'] as const;

/** Every service card under one read, as 功能 and AI 引擎 split them. */
function ServicesData() {
  const s = useServices();
  const components = useComponents();
  return (
    <>
      <ServiceCards s={s} ids={ALL} components={components} />
      <ComponentsSection c={components} />
    </>
  );
}

function draw(records: Record<ServiceId, ServiceRecord>, runtimes: Record<ServiceId, RuntimeService | null>) {
  const props: ServicesGroupProps = { ids: ALL, records, runtimes, onStart: vi.fn(), onStop: vi.fn(), onRestart: vi.fn(), onLogs: vi.fn(), disabled: false };
  render(
    <Harness>
      <ServicesGroup {...props} />
    </Harness>,
  );
  return props;
}

const card = (name: string) => screen.getByRole('region', { name });
const head = (name: string) => card(name).querySelector('header') as HTMLElement;
const lamp = (name: string) => head(name).querySelector('[data-stub="StatusTag"]')?.textContent ?? null;
const seg = (name: string) => within(head(name)).getByRole('radiogroup', { name: `${name} 连接方式` });
const pick = (name: string, mode: string) => act(async () => void fireEvent.click(within(seg(name)).getByRole('radio', { name: mode })));
const picked = (name: string) => within(seg(name)).getAllByRole('radio').find((r) => r.getAttribute('aria-checked') === 'true')?.textContent;
const fields = () => screen.queryAllByRole('textbox').map((f) => f.getAttribute('aria-label'));
const type = (label: string, value: string) => fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });
const click = (el: Element) => act(async () => void fireEvent.click(el));
const apply = () => click(screen.getByRole('button', { name: '应用' }));
const toast = () => screen.queryByTestId('toast')?.textContent ?? null;
const providerLamp = (value: string) => document.querySelector(`tr[data-row-id="${value}"] [data-stub="StatusTag"]`)?.textContent ?? null;
const VOICE = '语音合成';
const SYNC = '口型同步接口';
/** The voice card's 运行方式 of the interface picked. */
const voiceSeg = (iface = SYNC) => within(card(VOICE)).getByRole('radiogroup', { name: `${iface} 运行方式` });
const pickVoice = (mode: string, iface = SYNC) => click(within(voiceSeg(iface)).getByRole('radio', { name: mode }));
const pickedVoice = (iface = SYNC) => within(voiceSeg(iface)).getAllByRole('radio').find((r) => r.getAttribute('aria-checked') === 'true')?.textContent;
/** The demo settings with the 口型同步接口 picked, so the voice card shows its 接法. */
const remoteNative = async (): Promise<Native> => {
  const n = await demoNative(null);
  return { ...n, saved: { ...n.saved, voiceProvider: 'gsv_remote' } };
};

describe('settings › 服务 cards', () => {
  beforeEach(async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    native = await remoteNative();
    goPage = vi.fn<Go>();
    diag = null;
    pluginsOn('motion_generation', 'motion_capture');
  });
  afterEach(() => pluginsReset());

  it('show each service\'s name, who uses it, its 接法 and its lamp on the head, with nothing to open', () => {
    draw(MIXED, MIXED_RT);
    const who: Array<[string, string, string]> = [['动作生成服务', '用于生成角色动作', '本机命令'], [LLM, 'Pi 选择「兼容 API」时使用', '地址']];
    for (const [name, use, mode] of who) {
      expect(head(name).textContent).toContain(use);
      expect(picked(name)).toBe(mode);
      expect(screen.queryByRole('button', { name: `${name} 接法` })).toBeNull();
    }
    expect(head(VOICE).textContent).toContain('所有角色共用，切换角色时换成该角色的声线');
    expect(pickedVoice()).toBe('SSH');
    expect(lamp(VOICE)).toBe('运行中');
    expect(lamp('动作生成服务')).toBe('启动失败');
    expect(card('动作生成服务').textContent).toContain('进程退出，代码 1');
    expect(fields()).toEqual([`${SYNC} 地址`, `${SYNC} SSH 主机`, `${SYNC} 启动脚本`, '动作生成服务 地址', '动作生成服务 命令', '动作生成服务 工作目录', `${LLM} 地址`]);
  });

  it('light the picked voice interface by whether it answers, and no lamp on another service that is off', () => {
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS.ready } } as WireDiagSlice;
    draw({ ...ALL_OFF, tts: { ...OFF, mode: 'url', url: 'http://10.0.0.5:9880' } }, NONE);
    expect(lamp(VOICE)).toBeNull();
    expect(providerLamp('sync')).toBe('就绪');
    expect(providerLamp('gsv')).toBeNull();
    expect(lamp('动作生成服务')).toBeNull();
    cleanup();
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS.unreachable } } as WireDiagSlice;
    draw({ ...ALL_OFF, tts: { ...OFF, mode: 'url', url: 'http://10.0.0.5:9880' } }, NONE);
    expect(providerLamp('sync')).toBe('无法连接：连接断开');
  });

  it('light another service on 地址 by whether its port took a connection at the last check', () => {
    const url = (reachable: boolean | null): RuntimeService => ({ mode: 'url', state: null, pid: null, detail: null, reachable });
    draw({ ...ALL_OFF, motion: { ...OFF, mode: 'url', url: 'http://10.0.0.5:7860' }, mocap: { ...OFF, mode: 'url', url: 'http://10.0.0.5:7870' },
      llm: { ...OFF, mode: 'url', url: 'http://10.0.0.5:8000/v1' } }, { ...NONE, motion: url(true), mocap: url(false), llm: url(null) });
    expect(lamp('动作生成服务')).toBe('可连接');
    expect(lamp('动捕服务')).toBe('无法连接');
    expect(lamp(LLM)).toBe('检测中');
  });

  it('give start, stop, restart and logs a name and a tooltip, only where the shell runs the service', () => {
    const p = draw(MIXED, MIXED_RT);
    const tts = head(VOICE);
    expect(within(tts).queryByRole('button', { name: `启动${SYNC}` })).toBeNull();
    for (const name of [`停止${SYNC}`, `重启${SYNC}`, `${SYNC}日志`]) {
      const b = within(tts).getByRole('button', { name });
      expect(b.getAttribute('title')).toBe(name);
      fireEvent.click(b);
    }
    expect([p.onStop, p.onRestart, p.onLogs].map((f) => (f as Mock).mock.calls)).toEqual([[['tts']], [['tts']], [['tts']]]);
    fireEvent.click(within(head('动作生成服务')).getByRole('button', { name: '启动动作生成服务' }));
    expect(p.onStart).toHaveBeenCalledWith('motion');
    expect(within(head(LLM)).queryAllByRole('button')).toHaveLength(0);
  });

  it('show only the picked 接法\'s fields', async () => {
    draw(ALL_OFF, NONE);
    expect(fields()).toEqual([]);
    await pickVoice('地址');
    expect(fields()).toEqual([`${SYNC} 地址`]);
    await pickVoice('SSH');
    expect(fields()).toEqual([`${SYNC} 地址`, `${SYNC} SSH 主机`, `${SYNC} 启动脚本`]);
    await pickVoice('本机命令');
    expect(fields()).toEqual([`${SYNC} 地址`, `${SYNC} 命令`, `${SYNC} 工作目录`]);
    await pick('动作生成服务', '本机命令');
    await pick('动作生成服务', '关闭');
    expect(fields()).toEqual([`${SYNC} 地址`, `${SYNC} 命令`, `${SYNC} 工作目录`]);
    expect(screen.getAllByRole('button', { name: '保存' }).map((x) => x.closest('[data-row]')?.getAttribute('data-row'))).toEqual(['ttsToken']);
  });

  it('show a change as one draft on the head and in the bottom bar, and apply it whole there; no 保存 of their own', async () => {
    const save = vi.spyOn(window.agenticComplex!.services, 'save');
    draw(MIXED, MIXED_RT);
    await pick('动作生成服务', '关闭');
    expect(picked('动作生成服务')).toBe('关闭');
    expect(head('动作生成服务').textContent).toContain('未应用 │ 当前：本机命令');
    // The lamp still says what runs: the saved record.
    expect(lamp('动作生成服务')).toBe('启动失败');
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 1 项');
    // The only 保存 left are the secrets', which go to agentd at once; the motion card on 关 shows none.
    expect(screen.getAllByRole('button', { name: '保存' }).map((b) => b.closest('[data-row]')?.getAttribute('data-row'))).toEqual(['ttsToken', 'svc_llm_key']);
    await pick('动作生成服务', '本机命令');
    expect(head('动作生成服务').textContent).not.toContain('未应用');
    await pick(LLM, '关闭');
    await apply();
    expect(save).toHaveBeenCalledWith('llm', OFF_URL(MIXED.llm));
  });

  it('send the command split on whitespace but not inside quotes, and show argv the same way', async () => {
    const save = vi.spyOn(window.agenticComplex!.services, 'save');
    draw(MIXED, MIXED_RT);
    const cmd = screen.getByRole('textbox', { name: '动作生成服务 命令' }) as HTMLInputElement;
    expect(cmd.value).toBe('python3 -m motion.serve --name "my model"');
    type('动作生成服务 命令', `  ./run.sh   --dir "/a b/c"  'say "hi"' "" `);
    await apply();
    expect(save).toHaveBeenCalledWith('motion', { ...MIXED.motion, command: ['./run.sh', '--dir', '/a b/c', 'say "hi"', ''] });
  });

  it('keep an ssh address that is not loopback with a port from being applied', async () => {
    const save = vi.spyOn(window.agenticComplex!.services, 'save');
    draw(MIXED, MIXED_RT);
    type(`${SYNC} 地址`, 'http://gpu-box:9880');
    expect(screen.getByRole('textbox', { name: `${SYNC} 地址` }).getAttribute('aria-invalid')).toBe('true');
    expect(within(card(VOICE)).getByRole('group', { name: '地址' }).textContent).toContain('本地或 SSH 模式须填写回环地址与端口号');
    await apply();
    expect(save).not.toHaveBeenCalled();
    expect(toast()).toBe(`未能保存${SYNC}：本地或 SSH 模式须填写回环地址与端口号`);
    expect(head(VOICE).textContent).toContain('未应用');
  });

  it('send the address, host, script and directory without the blanks around them', async () => {
    const save = vi.spyOn(window.agenticComplex!.services, 'save');
    draw(ALL_OFF, NONE);
    await pickVoice('SSH');
    type(`${SYNC} 地址`, ' http://127.0.0.1:9880\n');
    type(`${SYNC} SSH 主机`, '  gpu-box ');
    type(`${SYNC} 启动脚本`, ' /srv/tts/ensure.sh ');
    await apply();
    expect(save).toHaveBeenLastCalledWith('tts', { ...OFF, mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '/srv/tts/ensure.sh' });
  });

  it('refuse an address with user information, a query or a fragment, as the shell and agentd do', async () => {
    draw(ALL_OFF, NONE);
    await pickVoice('地址');
    const url = screen.getByRole('textbox', { name: `${SYNC} 地址` });
    for (const value of ['http://me:pw@gpu-box:9880', 'http://me@gpu-box:9880', 'http://gpu-box:9880/?a=1', 'http://gpu-box:9880/#x']) {
      fireEvent.change(url, { target: { value } });
      expect(url.getAttribute('aria-invalid'), value).toBe('true');
      expect(within(card(VOICE)).getByRole('group', { name: '地址' }).textContent, value).toContain('不得包含用户名、密码、查询参数或片段标识符');
    }
  });

  it('hold each card\'s token or key and its test while the card has a draft, so a secret is never saved or tried for the address that runs', async () => {
    pluginsOn();
    onTestFinished(() => pluginsReset());
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    draw(MIXED, MIXED_RT);
    await act(async () => {});
    const off = (name: string, rowId: string, button: string) => within(within(card(name)).getByRole('group', { name: rowId })).getByRole('button', { name: button }).getAttribute('aria-disabled');
    fireEvent.change(within(card('语音合成')).getByLabelText('令牌', { selector: 'input' }), { target: { value: 'b-token' } });
    fireEvent.change(within(card('动作生成服务')).getByLabelText('动作生成服务令牌', { selector: 'input' }), { target: { value: 'm-token' } });
    fireEvent.change(within(card(LLM)).getByLabelText('自建模型接口 API Key', { selector: 'input' }), { target: { value: 'llm-0123456789' } });
    expect([off('语音合成', '令牌', '保存'), off('语音合成', '测试连接', '测试'), off('动作生成服务', '令牌', '保存'), off(LLM, 'API Key', '保存')]).toEqual([null, null, null, null]);
    type(`${SYNC} 地址`, 'http://127.0.0.1:9881');
    type('动作生成服务 工作目录', '/Users/me/motion2');
    type(`${LLM} 地址`, 'http://10.0.0.6:8000/v1');
    expect([off('语音合成', '令牌', '保存'), off('语音合成', '测试连接', '测试'), off('动作生成服务', '令牌', '保存'), off(LLM, 'API Key', '保存')]).toEqual(['true', 'true', 'true', 'true']);
    request.mockClear();
    for (const [name, rowId, button] of [['语音合成', '令牌', '保存'], ['语音合成', '测试连接', '测试'], ['动作生成服务', '令牌', '保存'], [LLM, 'API Key', '保存']] as const)
      await click(within(within(card(name)).getByRole('group', { name: rowId })).getByRole('button', { name: button }));
    expect(request.mock.calls.filter((c) => c[0] !== 'GET')).toEqual([]);
  });

  it('offer the three voice interfaces as one choice that writes voiceProvider, each with its own 运行方式', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw(ALL_OFF, NONE);
    const choice = within(card(VOICE)).getByRole('grid', { name: '语音合成接口' });
    expect(within(choice).getAllByRole('radio').map((r) => [r.getAttribute('aria-label'), r.getAttribute('aria-checked')])).toEqual([
      ['Breeze', 'false'], ['GPT-SoVITS 接口', 'true'], ['OpenAI 兼容接口', 'false'], [SYNC, 'false'],
    ]);
    expect(within(choice).getByRole('row', { name: new RegExp('GPT-SoVITS 接口') }).textContent).toContain('兼容原版 GPT-SoVITS 的 /tts 接口，同时适用于 gsv.cpp、MLX 及各加速版本');
    expect(within(choice).getByRole('row', { name: new RegExp('OpenAI 兼容接口') }).textContent).toContain('标准 /v1/audio/speech 接口，使用服务端自带音色');
    expect(within(choice).getByRole('row', { name: new RegExp(SYNC) }).textContent).toContain('本应用专用语音服务，支持同步输出口型时间戳，需配备 NVIDIA 显卡');
    expect(within(head(VOICE)).queryAllByRole('radiogroup')).toHaveLength(0);
    expect(within(voiceSeg('GPT-SoVITS 接口')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['应用内置', '地址', 'SSH', '本机命令']);
    expect(pickedVoice('GPT-SoVITS 接口')).toBe('应用内置');
    expect(fields()).toEqual([]);
    await click(within(choice).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'openai_speech' });
    expect(within(voiceSeg('OpenAI 兼容接口')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['地址', 'SSH', '本机命令']);
    expect(pickedVoice('OpenAI 兼容接口')).toBeUndefined();
    expect(providerLamp('openai')).toBe('未填写地址');
    await pickVoice('地址', 'OpenAI 兼容接口');
    expect(fields()).toEqual(['OpenAI 兼容接口 地址']);
    expect(within(card(VOICE)).getByLabelText('API Key', { selector: 'input' })).toBeTruthy();
    await click(within(choice).getByRole('radio', { name: SYNC }));
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'gsv_remote' });
    expect(fields()).toEqual([]);
  });

  it('run the GPT-SoVITS 接口 on its own service: 地址 picks gsv_api and drafts that mode, 应用内置 goes back to gsv_cpp', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const services = vi.spyOn(window.agenticComplex!.services, 'save');
    draw({ ...ALL_OFF, tts_api: { ...OFF, url: 'http://127.0.0.1:9880' } }, NONE);
    await pickVoice('地址', 'GPT-SoVITS 接口');
    // The switch waits for its service's record: both go with 应用.
    expect(save).not.toHaveBeenCalled();
    expect(fields()).toEqual(['GPT-SoVITS 接口 地址']);
    expect((screen.getByRole('textbox', { name: 'GPT-SoVITS 接口 地址' }) as HTMLInputElement).value).toBe('http://127.0.0.1:9880');
    expect(head(VOICE).textContent).toContain('未应用 │ 当前：关闭');
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 2 项');
    await apply();
    expect(services).toHaveBeenCalledWith('tts_api', { ...OFF, mode: 'url', url: 'http://127.0.0.1:9880' });
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'gsv_api' });
    expect(services.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]!);
    await pickVoice('应用内置', 'GPT-SoVITS 接口');
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'gsv_cpp' });
    expect(fields()).toEqual([]);
  });

  it('a discarded 应用内置 → 地址 keeps 应用内置: nothing was saved', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw({ ...ALL_OFF, tts_api: { ...OFF, url: 'http://127.0.0.1:9880' } }, NONE);
    await pickVoice('地址', 'GPT-SoVITS 接口');
    await click(within(screen.getByRole('region', { name: '未应用的改动' })).getByRole('button', { name: '撤销' }));
    expect(save).not.toHaveBeenCalled();
    expect(pickedVoice('GPT-SoVITS 接口')).toBe('应用内置');
    expect(fields()).toEqual([]);
  });

  it('applies 应用内置 → 地址 while the backend is down: both go through the shell', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    agentdOff = true;
    draw({ ...ALL_OFF, tts_api: { ...OFF, url: 'http://127.0.0.1:9880' } }, NONE);
    await pickVoice('地址', 'GPT-SoVITS 接口');
    expect(screen.getByRole('button', { name: '应用' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('leaving 设置 with 应用内置 → 地址 drafted while the backend is down offers 应用, as the bar does', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    agentdOff = true;
    const props: ServicesGroupProps = { ids: ALL, records: { ...ALL_OFF, tts_api: { ...OFF, url: 'http://127.0.0.1:9880' } }, runtimes: NONE, onStart: vi.fn(), onStop: vi.fn(), onRestart: vi.fn(), onLogs: vi.fn(), disabled: false };
    const root = createRootRoute({
      component: () => (
        <Harness>
          <ServicesGroup {...props} />
          <LeaveGuard />
        </Harness>
      ),
    });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/settings'] }) });
    render(<RouterProvider router={router} />);
    await screen.findByRole('region', { name: VOICE });
    await pickVoice('地址', 'GPT-SoVITS 接口');
    await act(async () => void router.navigate({ to: '/elsewhere' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: '应用' })).toBeTruthy();
    expect(dialog.textContent).not.toContain('当前无法应用');
  });

  it('a service refused on 应用 leaves the voice interface as it was', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    vi.spyOn(window.agenticComplex!.services, 'save').mockResolvedValue({ ok: false, error: 'write_failed', message: '磁盘已满' });
    draw({ ...ALL_OFF, tts_api: { ...OFF, url: 'http://127.0.0.1:9880' } }, NONE);
    await pickVoice('地址', 'GPT-SoVITS 接口');
    await apply();
    expect(save).not.toHaveBeenCalled();
    expect(head(VOICE).textContent).toContain('未应用');
  });

  it('a token typed on one interface is not carried to another', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_api' } };
    draw({ ...ALL_OFF, tts_api: { ...OFF, mode: 'url', url: 'http://127.0.0.1:9880' }, tts_openai: { ...OFF, mode: 'url', url: 'http://127.0.0.1:8880' } }, NONE);
    fireEvent.change(within(card(VOICE)).getByLabelText('令牌', { selector: 'input' }), { target: { value: 'gsv-token' } });
    await click(within(within(card(VOICE)).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect((within(card(VOICE)).getByLabelText('API Key', { selector: 'input' }) as HTMLInputElement).value).toBe('');
  });

  it('after a switch of interface, says 重启后台服务后生效 in place of the lamp and the test until the backend restarts', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_api' } };
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS.ready } } as WireDiagSlice;
    draw({ ...ALL_OFF, tts_api: { ...OFF, mode: 'url', url: 'http://127.0.0.1:9880' }, tts_openai: { ...OFF, mode: 'url', url: 'http://127.0.0.1:8880' } }, NONE);
    expect(providerLamp('gsv')).toBe('就绪');
    await click(within(within(card(VOICE)).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect(providerLamp('openai')).toBe('重启后台服务后生效');
    const test = within(card(VOICE)).getByRole('group', { name: '测试连接' });
    expect(within(test).queryByRole('button', { name: '测试' })).toBeNull();
    expect(test.textContent).toContain('重启后台服务后生效');
  });

  it('a motion or mocap service whose plug-in is off is one line, and says so with nothing to start where a link opens it', () => {
    pluginsReset();
    const url: RuntimeService = { mode: 'url', state: null, pid: null, detail: null, reachable: null };
    const local: RuntimeService = { mode: 'local', state: { kind: 'stopped' }, pid: null, detail: null, reachable: null };
    const records = { ...ALL_OFF, motion: { ...OFF, mode: 'url' as const, url: 'http://10.0.0.5:7860' }, mocap: { ...OFF, mode: 'local' as const, url: 'http://127.0.0.1:7870', command: ['run'] } };
    draw(records, { ...NONE, motion: url, mocap: local });
    expect(screen.queryByRole('region', { name: '动捕服务' })).toBeNull();
    expect(screen.queryByRole('button', { name: '启动动捕服务' })).toBeNull();
    cleanup();
    item = 'svc_mocap';
    draw(records, { ...NONE, motion: url, mocap: local });
    expect(lamp('动捕服务')).toBe('未启用：功能已关闭');
    expect(within(head('动捕服务')).queryByRole('button', { name: '启动动捕服务' })).toBeNull();
  });

  it('the voice service with the voice plug-in off offers no start, stop or restart and no run lamp', () => {
    setPlugins({ [pluginKey('voice')]: false });
    draw(MIXED, MIXED_RT);
    const tts = head(VOICE);
    for (const name of [`启动${SYNC}`, `停止${SYNC}`, `重启${SYNC}`]) expect(within(tts).queryByRole('button', { name })).toBeNull();
    expect(within(tts).queryByText('运行中')).toBeNull();
  });

  it('under 应用内置 offer 合成档位, 快速 turbo or 细腻 dev, which writes gsvVariant; a service of its own has none', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp', gsvVariant: 'v5turbo' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw(ALL_OFF, NONE);
    const row = within(card(VOICE)).getByRole('group', { name: '合成档位' });
    expect(within(row).getAllByRole('radio').map((r) => [r.textContent, r.getAttribute('aria-checked')])).toEqual([['快速 turbo', 'true'], ['细腻 dev', 'false']]);
    await click(within(row).getByRole('radio', { name: '细腻 dev' }));
    expect(save).toHaveBeenLastCalledWith({ gsvVariant: 'v5dev' });
    await click(within(within(card(VOICE)).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect(within(card(VOICE)).queryByRole('group', { name: '合成档位' })).toBeNull();
  });

  it('leave the 口型同步接口\'s 接法 unpicked for an off record and light it as 未填写地址', () => {
    draw(ALL_OFF, NONE);
    expect(pickedVoice()).toBeUndefined();
    expect(providerLamp('sync')).toBe('未填写地址');
    expect(providerLamp('gsv')).toBeNull();
  });

  it('joinCommand undoes splitCommand', () => {
    const argv = ['a', 'b c', '', `it's`, 'x"y'];
    expect(splitCommand(joinCommand(argv))).toEqual(argv);
    for (const both of [['run', `a'b"c`, 'x'], [`'"`, `"' `, ` a "b" 'c' `, '', `''`, `""`]]) expect(splitCommand(joinCommand(both)), joinCommand(both)).toEqual(both);
  });
});

const OFF_URL = (r: ServiceRecord): ServiceRecord => ({ ...r, mode: 'off' });

describe('settings › 服务 wired to services.* and app.runtime', () => {
  beforeEach(async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    native = await remoteNative();
    goPage = vi.fn<Go>();
    diag = null;
    pluginsOn('motion_generation', 'motion_capture');
  });
  afterEach(() => pluginsReset());

  const bridge = () => window.agenticComplex!;
  /** Answers every agentd call with `reply` but GET /voice/models, which the voice card reads for Breeze's estimate. */
  const answer = (reply: { status: number; body: unknown }) => {
    const agentd = bridge().agentd;
    const real = agentd.request.bind(agentd);
    return vi.spyOn(agentd, 'request').mockImplementation(((method, path, ...rest) =>
      path === '/voice/models' ? real(method, path, ...rest) : Promise.resolve(reply)) as typeof agentd.request);
  };
  const mount = async () => {
    item = 'svc_llm';
    render(
      <Harness>
        <ServicesData />
      </Harness>,
    );
    await screen.findByRole('region', { name: LLM });
  };
  const applyLlmUrl = async (url: string) => {
    await pick(LLM, '地址');
    type(`${LLM} 地址`, url);
    await apply();
  };

  it('applies through services.save and shows the record read back as saved', async () => {
    const save = vi.spyOn(bridge().services, 'save');
    await mount();
    await applyLlmUrl('https://llm.example:8000/v1');
    expect(save).toHaveBeenCalledWith('llm', { mode: 'url', url: 'https://llm.example:8000/v1', ssh_host: '', start_script: '', command: [], cwd: '' });
    expect(toast()).toBe('已应用 1 项');
    expect(picked(LLM)).toBe('地址');
    expect(head(LLM).textContent).not.toContain('未应用');
    expect((screen.getByRole('textbox', { name: `${LLM} 地址` }) as HTMLInputElement).value).toBe('https://llm.example:8000/v1');
  });

  it('reads the state again after applying: a service now run over ssh shows 运行中', async () => {
    await mount();
    await pickVoice('SSH');
    type(`${SYNC} 地址`, 'http://127.0.0.1:9880');
    type(`${SYNC} SSH 主机`, 'gpu-box');
    await apply();
    await vi.waitFor(() => expect(lamp(VOICE)).toBe('运行中'));
  });

  it('invalid_record: says the shell\'s message, marks that field and keeps the draft', async () => {
    const message = '服务 llm 的地址要用 https://（本机可用 http）';
    vi.spyOn(bridge().services, 'save').mockResolvedValue({ ok: false, error: 'invalid_record', field: 'url', message });
    await mount();
    await applyLlmUrl('http://10.0.0.5:8000/v1');
    expect(toast()).toBe(`未能保存${LLM}：${message}`);
    expect(screen.getByRole('textbox', { name: `${LLM} 地址` }).getAttribute('aria-invalid')).toBe('true');
    expect(within(card(LLM)).getByRole('group', { name: '地址' }).textContent).toContain(message);
    expect(head(LLM).textContent).toContain('未应用');
  });

  it('a declined save says nothing and keeps the draft; the other refusals each say a fixed reason', async () => {
    const save = vi.spyOn(bridge().services, 'save').mockResolvedValue({ ok: false, error: 'declined' });
    await mount();
    await applyLlmUrl('https://llm.example/v1');
    expect(toast()).toBeNull();
    save.mockResolvedValue({ ok: false, error: 'write_failed', message: 'EACCES' });
    await apply();
    expect(toast()).toBe(`未能保存${LLM}：写入配置文件失败`);
  });

  it('ttsTokenCleared: names the voice card, where the token is saved again', async () => {
    vi.spyOn(bridge().services, 'save').mockResolvedValue({ ok: true, ttsTokenCleared: true });
    await mount();
    await pickVoice('地址');
    type(`${SYNC} 地址`, 'http://10.0.0.5:9880');
    await apply();
    expect(toast()).toBe('口型同步接口地址已更改，原有令牌已清除，请在「功能 › 语音」中重新保存令牌');
  });

  it('start, stop and restart call their op; a failure says why with the script\'s line; logs open the services source', async () => {
    await bridge().services.save('tts', { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '', command: [], cwd: '' });
    await bridge().services.save('motion', { mode: 'local', url: 'http://127.0.0.1:7860', ssh_host: '', start_script: '', command: ['run'], cwd: '' });
    const runtime = bridge().app.runtime.bind(bridge().app);
    vi.spyOn(bridge().app, 'runtime').mockImplementation(async () => {
      const r = await runtime();
      return { ...r, services: { ...r.services, motion: { mode: 'local', state: { kind: 'failed', reason: '进程退出，代码 1' }, pid: null, detail: null, reachable: null } } };
    });
    const ops = bridge().services;
    const stop = vi.spyOn(ops, 'stop').mockResolvedValue({ ok: false, error: 'stop_failed', line: 'ssh: connect to host gpu-box port 22: Connection refused' });
    const restart = vi.spyOn(ops, 'restart');
    const start = vi.spyOn(ops, 'start');
    await mount();
    await vi.waitFor(() => expect(lamp(VOICE)).toBe('运行中'));
    const tts = head(VOICE);
    await click(within(tts).getByRole('button', { name: `停止${SYNC}` }));
    expect(stop).toHaveBeenCalledWith('tts');
    expect(toast()).toBe(`未能停止${SYNC} │ ssh: connect to host gpu-box port 22: Connection refused`);
    await click(within(tts).getByRole('button', { name: `重启${SYNC}` }));
    expect(restart).toHaveBeenCalledWith('tts');
    expect(toast()).toBe(`已重启${SYNC}`);
    await click(within(head('动作生成服务')).getByRole('button', { name: '启动动作生成服务' }));
    expect(start).toHaveBeenCalledWith('motion');
    start.mockResolvedValueOnce({ ok: false, error: 'plugin_off', line: null });
    await click(within(head('动作生成服务')).getByRole('button', { name: '启动动作生成服务' }));
    expect(toast()).toBe('未能启动动作生成服务：所需功能已关闭，请在「功能」中开启');
    await click(within(tts).getByRole('button', { name: `${SYNC}日志` }));
    expect(goPage).toHaveBeenCalledWith({ page: 'diag', tab: 'logs', src: 'services' });
  });

  it('offers no logs key outside developer mode, where 诊断 does not open', async () => {
    await bridge().services.save('tts', { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '', command: [], cwd: '' });
    setDevMode(false);
    onTestFinished(() => localStorage.removeItem('ef.devMode'));
    await mount();
    await vi.waitFor(() => expect(lamp(VOICE)).toBe('运行中'));
    expect(within(head(VOICE)).getByRole('button', { name: `重启${SYNC}` })).toBeTruthy();
    expect(within(head(VOICE)).queryByRole('button', { name: `${SYNC}日志` })).toBeNull();
  });

  it('runs 应用内置 on the engine 组件 reads, shown under it with the base model download instead of in 组件', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS_LOCAL.base_downloading } } as WireDiagSlice;
    await mount();
    const engine = await within(card(VOICE)).findByRole('group', { name: 'GPT-SoVITS 引擎' });
    expect(engine.textContent).toContain('1.0.0');
    expect(within(card(VOICE)).getByRole('meter', { name: '底模下载进度' }).getAttribute('aria-valuenow')).toBe('42');
    expect(providerLamp('gsv')).toBe('底模下载中');
    expect(within(screen.getByRole('region', { name: '组件' })).queryByRole('group', { name: 'GPT-SoVITS 引擎' })).toBeNull();
    expect(within(screen.getByRole('region', { name: '组件' })).getByRole('group', { name: 'Pi 运行时' })).toBeTruthy();
  });

  it('cancels the base model download from its progress row', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS_LOCAL.base_downloading } } as WireDiagSlice;
    const request = answer({ status: 200, body: { state: 'absent' } });
    await mount();
    const row = within(card(VOICE)).getByRole('group', { name: '底模' });
    await click(within(row).getByRole('button', { name: '取消' }));
    expect(request.mock.calls.map((c) => [c[0], c[1], c[2]])).toContainEqual(['POST', '/voice/base/cancel', undefined]);
  });

  it('offers the absent base model with its size and sources, and 下载 asks agentd to download it', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS_LOCAL.base_absent } } as WireDiagSlice;
    const request = answer({ status: 200, body: { state: 'downloading' } });
    await mount();
    const row = within(card(VOICE)).getByRole('group', { name: '底模' });
    expect(row.textContent).toContain('未下载 │ 约 2.6 GB，来自 GitHub、Hugging Face');
    expect(within(card(VOICE)).queryByRole('meter', { name: '底模下载进度' })).toBeNull();
    expect(providerLamp('gsv')).toBe('底模未下载');
    await click(within(row).getByRole('button', { name: '下载' }));
    expect(request.mock.calls.map((c) => [c[0], c[1]])).toContainEqual(['POST', '/voice/base/retry']);
    const tip = async (name: string) => {
      await click(within(within(card(VOICE)).getByRole('group', { name })).getByRole('button', { name: '说明' }));
      return [...document.querySelectorAll('[role="tooltip"]')].map((t) => t.textContent).join('\n');
    };
    expect(await tip('GPT-SoVITS 引擎')).toContain('首次使用时将先征得确认，再下载约 2.6 GB 的底模文件。');
    expect(await tip('合成档位')).toContain('首次启用细腻模式前将征得确认，并额外下载约 0.8 GB 底模文件。若显卡性能较弱');
  });

  it('imports the absent base model from a picked folder, and posts nothing when the pick is cancelled', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS_LOCAL.base_absent } } as WireDiagSlice;
    const request = answer({ status: 200, body: { state: 'downloading' } });
    const folder = { handle: 'base-handle', displayName: 'GSV.CPP' };
    const pick = vi.spyOn(bridge().files, 'pickFolder').mockResolvedValueOnce(null).mockResolvedValueOnce(folder);
    await mount();
    const row = within(card(VOICE)).getByRole('group', { name: '底模' });
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label') || b.textContent)).toEqual(['说明', '从文件夹导入', '下载']);
    const imports = () => request.mock.calls.filter((c) => c[1] === '/voice/base/import');
    await click(within(row).getByRole('button', { name: '从文件夹导入' }));
    expect(pick).toHaveBeenCalledWith({ purpose: 'voice_base' });
    expect(imports()).toEqual([]);
    await click(within(row).getByRole('button', { name: '从文件夹导入' }));
    expect(imports().map((c) => [c[0], c[2]])).toEqual([['POST', { folder }]]);
    request.mockResolvedValue({ status: 404, body: null, error: { code: 'no_base' } });
    pick.mockResolvedValueOnce(folder);
    await click(within(row).getByRole('button', { name: '从文件夹导入' }));
    await vi.waitFor(() => expect(toast()).toMatch(/^导入底模失败：/));
    await click(within(row).getByRole('button', { name: '说明' }));
    expect([...document.querySelectorAll('[role="tooltip"]')].map((t) => t.textContent).join('\n')).toContain(
      '亦可手动下载以下文件并放入同一文件夹后导入：Hugging Face 仓库 KakaruHayate/GSV.CPP 中的文件，以及 GitHub 仓库 r9y9/open_jtalk 发布的 open_jtalk_dic_utf_8-1.11.tar.gz。');
  });

  it('says how many files the folder lacked after a failed import and offers the import again beside 重试', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    const failed = (reason: string) => ({ ...WIRE_TTS_LOCAL.base_absent, state: 'unreachable', reason });
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: failed('base_failed:import_missing:3') } } as WireDiagSlice;
    const request = answer({ status: 200, body: { state: 'downloading' } });
    const folder = { handle: 'base-handle', displayName: 'GSV.CPP' };
    vi.spyOn(bridge().files, 'pickFolder').mockResolvedValueOnce(folder);
    await mount();
    const row = within(card(VOICE)).getByRole('group', { name: '底模' });
    expect(row.textContent).toContain('所选文件夹缺少 3 个必需底模文件');
    expect(within(row).getAllByRole('button').map((b) => b.textContent)).toEqual(['从文件夹导入', '重试']);
    await click(within(row).getByRole('button', { name: '从文件夹导入' }));
    expect(request.mock.calls.map((c) => [c[0], c[1], c[2]])).toContainEqual(['POST', '/voice/base/import', { folder }]);
    cleanup();
    diag = { connections: { ...WIRE_DIAG_CONNECTIONS, tts: failed('base_failed:download:gsv-ar-q8.gguf') } } as WireDiagSlice;
    await mount();
    expect(within(card(VOICE)).getByRole('group', { name: '底模' }).textContent).toContain('底模下载失败');
  });
});
