import type { ComponentProps, ReactNode } from 'react';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeService } from '../../src/bridge/runtimeSnapshot';
import type { WireComponents } from '../../src/bridge/components';
import type { WireDiagSlice } from '../../src/pages/settings/wire';
import { WIRE_DIAG_CONNECTIONS, WIRE_TTS } from '../../src/mock/fixtures';
import { DIAG_STATE } from '../../src/mock/diag';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import { ComponentsSection, useComponents } from '../../src/pages/settings/groups/Components';
import { ServiceCards, useServices } from '../../src/pages/settings/groups/ServicesData';
import { OPEN_HELP } from '../../src/features/help/open';
import type { Go } from '../../src/shell/nav';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';
import { labelOf } from '../../src/pages/settings/registry';
import { SERVICE_NAME, serviceRow } from '../../src/pages/settings/servicesDraft';
import type { ServiceId, ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

// findBy*/waitFor give up after 1 s by default, which a loaded gate machine can exceed between a click and its render.
configure({ asyncUtilTimeout: 3000 });

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  // A voice interface switched in one test waits for a restart in the next one's page otherwise.
  localStorage.removeItem('ef.settings.pendingRestart');
  localStorage.removeItem('ef.settings.voiceRunMode');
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
  const props: ComponentProps<typeof ServicesGroup> = { ids: ALL, records, runtimes, onStart: vi.fn(), onStop: vi.fn(), onRestart: vi.fn(), onLogs: vi.fn(), disabled: false };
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
/** The 语音模型 fold's closed line, which names Breeze's current model while Breeze runs built in. */
const breezeModel = () => within(card(VOICE)).queryByRole('button', { name: /^语音模型/ })?.textContent ?? '';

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

  it('say an emptied address must be filled in, not that it has the wrong start', async () => {
    draw(MIXED, MIXED_RT);
    type('动作生成服务 地址', '');
    const said = within(card('动作生成服务')).getByRole('group', { name: '地址' }).textContent;
    expect(said).toContain('请填写服务地址');
    expect(said).not.toContain('须以 http');
  });

  it('say under the motion address why its service does not answer and what to do, with its deployment steps a click away', async () => {
    const opened = vi.fn();
    window.addEventListener(OPEN_HELP, opened);
    onTestFinished(() => window.removeEventListener(OPEN_HELP, opened));
    const records = { ...ALL_OFF, motion: { ...OFF, mode: 'url' as const, url: 'http://127.0.0.1:48830' } };
    draw(records, { ...NONE, motion: { mode: 'url', state: null, pid: null, detail: null, reachable: false } });
    expect(lamp('动作生成服务')).toBe('无法连接');
    const row = () => within(card('动作生成服务')).getByRole('group', { name: '地址' });
    expect(row().textContent).toContain('这个地址没有响应。请确认服务已启动、地址填写正确，再测试');
    await click(within(row()).getByRole('button', { name: '部署指南' }));
    expect(opened.mock.calls[0]?.[0]).toMatchObject({ detail: { entryId: 'motion-generation' } });
    // An emptied address says it must be filled in, not that nothing answers there; the steps stay a click away.
    type('动作生成服务 地址', '');
    expect(row().textContent).toContain('请填写服务地址');
    expect(row().textContent).not.toContain('这个地址没有响应');
    expect(within(row()).getByRole('button', { name: '部署指南' })).toBeTruthy();
  });

  it('name a voice interface\'s service in words wherever a draft of it is listed', () => {
    for (const id of ['tts_api', 'tts_openai', 'tts_breeze'] as const) expect(labelOf(serviceRow(id))).toBe(SERVICE_NAME[id]);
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
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'gsv_api' });
    await apply();
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'gsv_cpp' });
    expect(fields()).toEqual([]);
  });

  it('run Breeze built in by default, with the same 运行方式 as the GPT-SoVITS 接口', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } };
    draw(ALL_OFF, NONE);
    expect(within(voiceSeg('Breeze')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['应用内置', '地址', 'SSH', '本机命令']);
    expect(pickedVoice('Breeze')).toBe('应用内置');
    expect(fields()).toEqual([]);
    await waitFor(() => expect(breezeModel()).toContain('标准 │ Q8_0'));
    expect(within(card(VOICE)).getByRole('row', { name: /Breeze/ }).textContent).toContain('GB');
  });

  it('run Breeze on a Breeze 服务: 地址 picks breeze_api and drafts that mode, 应用内置 goes back to breeze_cpp and its model', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const services = vi.spyOn(window.agenticComplex!.services, 'save');
    draw({ ...ALL_OFF, tts_breeze: { ...OFF, url: 'http://127.0.0.1:8090' } }, NONE);
    await waitFor(() => expect(breezeModel()).toContain('标准 │ Q8_0'));
    await pickVoice('地址', 'Breeze');
    // The switch waits for its service's record: both go with 应用.
    expect(save).not.toHaveBeenCalled();
    expect(pickedVoice('Breeze')).toBe('地址');
    expect(fields()).toEqual(['Breeze 服务 地址']);
    expect((screen.getByRole('textbox', { name: 'Breeze 服务 地址' }) as HTMLInputElement).value).toBe('http://127.0.0.1:8090');
    expect(within(card(VOICE)).getByLabelText('令牌', { selector: 'input' })).toBeTruthy();
    expect(breezeModel()).not.toContain('Q8_0');
    expect(within(card(VOICE)).getByRole('row', { name: /Breeze/ }).textContent).not.toContain('GB');
    expect(within(card(VOICE)).getByRole('group', { name: '句中声音' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 2 项');
    await apply();
    expect(services).toHaveBeenCalledWith('tts_breeze', { ...OFF, mode: 'url', url: 'http://127.0.0.1:8090' });
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'breeze_api' });
    await pickVoice('应用内置', 'Breeze');
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'breeze_api' });
    await apply();
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'breeze_cpp' });
    expect(fields()).toEqual([]);
    expect(within(card(VOICE)).queryByLabelText('令牌', { selector: 'input' })).toBeNull();
    await waitFor(() => expect(breezeModel()).toContain('标准 │ Q8_0'));
  });

  it('drops the Breeze 服务 draft that 地址 started when 应用内置 is picked again before 应用', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw({ ...ALL_OFF, tts_breeze: { ...OFF, url: 'http://127.0.0.1:8090' } }, NONE);
    await pickVoice('地址', 'Breeze');
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 2 项');
    await pickVoice('应用内置', 'Breeze');
    expect(pickedVoice('Breeze')).toBe('应用内置');
    expect(screen.queryByRole('region', { name: '未应用的改动' })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('holds OpenAI 兼容接口 picked on a service that has no 接法 as a draft, as Breeze and the GPT-SoVITS 接口 are', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw(ALL_OFF, NONE);
    const grid = () => within(card(VOICE)).getByRole('grid', { name: '语音合成接口' });
    await click(within(grid()).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 2 项');
    await click(within(grid()).getByRole('radio', { name: SYNC }));
    expect(screen.queryByRole('region', { name: '未应用的改动' })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('opens the address of an OpenAI 兼容接口 picked on a service with no 接法, and keeps 应用 from saving the switch while that address is empty', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const services = vi.spyOn(window.agenticComplex!.services, 'save');
    draw(ALL_OFF, NONE);
    await click(within(within(card(VOICE)).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect(pickedVoice('OpenAI 兼容接口')).toBe('地址');
    const url = () => within(card(VOICE)).getByRole('group', { name: '地址' });
    expect(url().textContent).toContain('请填写服务地址');
    await apply();
    expect(services).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(toast()).toContain('未能保存OpenAI 兼容接口：请填写服务地址');
    type('OpenAI 兼容接口 地址', 'https://api.example.com');
    await apply();
    expect(services).toHaveBeenCalledWith('tts_openai', { ...OFF, mode: 'url', url: 'https://api.example.com' });
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'openai_speech' });
  });

  it('lights an interface whose service has no address saved as 未应用 once one is typed, and 未填写地址 only while none is', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'openai_speech' } };
    draw(ALL_OFF, NONE);
    expect(providerLamp('openai')).toBe('未填写地址');
    await pickVoice('地址', 'OpenAI 兼容接口');
    expect(providerLamp('openai')).toBe('未填写地址');
    type('OpenAI 兼容接口 地址', 'https://api.example.com');
    expect(providerLamp('openai')).toBe('未应用 │ 点击底部「应用」后切换');
  });

  it('saves a voice service whose address was emptied as having none once 应用内置 is picked, so 应用 goes through', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_api' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const services = vi.spyOn(window.agenticComplex!.services, 'save');
    draw({ ...ALL_OFF, tts_breeze: { ...OFF, mode: 'url', url: 'http://127.0.0.1:59999' } }, NONE);
    type('Breeze 服务 地址', '');
    await pickVoice('应用内置', 'Breeze');
    await apply();
    expect(services).toHaveBeenCalledWith('tts_breeze', OFF);
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'breeze_cpp' });
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).not.toContain('未应用');
  });

  it('removes a saved voice service address and its key with 移除, through 应用', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } };
    const services = vi.spyOn(window.agenticComplex!.services, 'save').mockResolvedValue({ ok: true, ttsTokenCleared: true });
    draw({ ...ALL_OFF, tts_openai: { ...OFF, mode: 'url', url: 'http://127.0.0.1:48931' } }, NONE);
    const grid = () => within(card(VOICE)).getByRole('grid', { name: '语音合成接口' });
    await click(within(grid()).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    await click(within(within(card(VOICE)).getByRole('group', { name: '地址' })).getByRole('button', { name: '移除' }));
    expect(fields()).toEqual([]);
    expect(services).not.toHaveBeenCalled();
    await click(within(grid()).getByRole('radio', { name: 'Breeze' }));
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 1 项');
    await apply();
    expect(services).toHaveBeenCalledWith('tts_openai', OFF);
    expect(toast()).toBe('已移除OpenAI 兼容接口的地址，保存的令牌或 API Key 也已清除');
  });

  it('holds the voice interface while 应用 writes its service, so the one saved is the one last picked', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    let written = () => {};
    vi.spyOn(window.agenticComplex!.services, 'save').mockImplementation(() => new Promise((ok) => (written = () => ok({ ok: true }))));
    draw({ ...ALL_OFF, tts_openai: { ...OFF, url: 'http://127.0.0.1:8000' } }, NONE);
    const grid = () => within(card(VOICE)).getByRole('grid', { name: '语音合成接口' });
    await click(within(grid()).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    await pickVoice('地址', 'OpenAI 兼容接口');
    await apply();
    expect(within(grid()).getByRole('radio', { name: 'Breeze' }).getAttribute('aria-disabled')).toBe('true');
    expect(voiceSeg('OpenAI 兼容接口').getAttribute('aria-disabled')).toBe('true');
    await click(within(grid()).getByRole('radio', { name: 'Breeze' }));
    expect(within(grid()).getByRole('radio', { name: 'OpenAI 兼容接口' }).getAttribute('aria-checked')).toBe('true');
    await act(async () => written());
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'openai_speech' });
    expect(within(grid()).getByRole('radio', { name: 'Breeze' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('brings Breeze back on the 运行方式 it was left on, though its 服务 still has an address', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } };
    draw({ ...ALL_OFF, tts_breeze: { ...OFF, mode: 'url', url: 'http://127.0.0.1:8090' } }, NONE);
    expect(pickedVoice('Breeze')).toBe('应用内置');
    const grid = () => within(card(VOICE)).getByRole('grid', { name: '语音合成接口' });
    await click(within(grid()).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    await click(within(grid()).getByRole('radio', { name: 'Breeze' }));
    expect(pickedVoice('Breeze')).toBe('应用内置');
  });

  it('selects the whole voice service address on focus, so typing replaces it', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_api' } };
    draw({ ...ALL_OFF, tts_breeze: { ...OFF, mode: 'url', url: 'http://127.0.0.1:8090' } }, NONE);
    const url = screen.getByRole('textbox', { name: 'Breeze 服务 地址' }) as HTMLInputElement;
    act(() => url.focus());
    expect([url.selectionStart, url.selectionEnd]).toEqual([0, url.value.length]);
  });

  it('saves the Breeze 服务\'s token for that service, and lights it as Breeze 服务未填写地址 when agentd says so', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'breeze_api' } };
    diag = { ...DIAG_STATE, connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_TTS.off, provider: 'breeze-api', reason: 'not_configured:breeze_api' } } };
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    draw({ ...ALL_OFF, tts_breeze: { ...OFF, mode: 'url', url: 'http://10.0.0.5:8090' } }, NONE);
    expect(pickedVoice('Breeze')).toBe('地址');
    expect(providerLamp('breeze')).toContain('Breeze 服务未填写地址');
    fireEvent.change(within(card(VOICE)).getByLabelText('令牌', { selector: 'input' }), { target: { value: 'b-token' } });
    await click(within(within(card(VOICE)).getByRole('group', { name: '令牌' })).getByRole('button', { name: '保存' }));
    expect(request.mock.calls.filter((c) => c[1] === '/voice/token').map((c) => c[2])).toEqual([{ token: 'b-token', service: 'tts_breeze' }]);
  });

  it('applies 应用内置 → 地址 while the backend is down: both go through the shell', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_cpp' } };
    agentdOff = true;
    draw({ ...ALL_OFF, tts_api: { ...OFF, url: 'http://127.0.0.1:9880' } }, NONE);
    await pickVoice('地址', 'GPT-SoVITS 接口');
    expect(screen.getByRole('button', { name: '应用' }).getAttribute('aria-disabled')).toBeNull();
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

  it('drop the motion test\'s result once another address is saved', async () => {
    const request = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/motion/test' ? ({ status: 200, body: { ok: true, total_ms: 900 } } as never) : request(method, path, body));
    const props = (url: string): ComponentProps<typeof ServicesGroup> => ({
      ids: ALL, records: { ...ALL_OFF, motion: { ...OFF, mode: 'url', url } }, runtimes: NONE, onStart: vi.fn(), onStop: vi.fn(), onRestart: vi.fn(), onLogs: vi.fn(), disabled: false,
    });
    const { rerender } = render(<Harness><ServicesGroup {...props('http://10.0.0.5:7860')} /></Harness>);
    const test = within(card('动作生成服务')).getByRole('button', { name: '测试连接' });
    await waitFor(() => expect(test.getAttribute('aria-disabled')).toBeNull());
    await click(test);
    await waitFor(() => expect(card('动作生成服务').textContent).toContain('生成延迟 900 ms'));
    rerender(<Harness><ServicesGroup {...props('http://10.0.0.6:7860')} /></Harness>);
    expect(card('动作生成服务').textContent).not.toContain('生成延迟 900 ms');
  });

  it('drop the motion test\'s last result while a new test runs', async () => {
    const request = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
    let answer: (() => void) | null = null;
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/motion/test'
        ? answer === null
          ? ({ status: 200, body: { ok: true, total_ms: 900 } } as never)
          : new Promise<never>(() => {})
        : request(method, path, body));
    render(<Harness><ServicesGroup ids={ALL} records={{ ...ALL_OFF, motion: { ...OFF, mode: 'url', url: 'http://10.0.0.5:7860' } }} runtimes={NONE} onStart={vi.fn()} onStop={vi.fn()} onRestart={vi.fn()} onLogs={vi.fn()} disabled={false} /></Harness>);
    const test = within(card('动作生成服务')).getByRole('button', { name: '测试连接' });
    await waitFor(() => expect(test.getAttribute('aria-disabled')).toBeNull());
    await click(test);
    await waitFor(() => expect(card('动作生成服务').textContent).toContain('生成延迟 900 ms'));
    answer = () => {};
    await click(test);
    expect(card('动作生成服务').textContent).not.toContain('生成延迟 900 ms');
  });

  it('a token typed on one interface is not carried to another', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_api' } };
    draw({ ...ALL_OFF, tts_api: { ...OFF, mode: 'url', url: 'http://127.0.0.1:9880' }, tts_openai: { ...OFF, mode: 'url', url: 'http://127.0.0.1:8880' } }, NONE);
    fireEvent.change(within(card(VOICE)).getByLabelText('令牌', { selector: 'input' }), { target: { value: 'gsv-token' } });
    await click(within(within(card(VOICE)).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect((within(card(VOICE)).getByLabelText('API Key', { selector: 'input' }) as HTMLInputElement).value).toBe('');
  });

  it('offers 选择音色 while the OpenAI 兼容接口 has no voice for her, landing on 音色 in her 声线', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'openai_speech' } };
    diag = { ...DIAG_STATE, connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_TTS.off, provider: 'openai-speech', reason: 'unsupported:no_openai_voice' } } };
    draw({ ...ALL_OFF, tts_openai: { ...OFF, mode: 'url', url: 'https://api.example.com' } }, NONE);
    await click(within(card(VOICE)).getByRole('button', { name: '选择音色' }));
    expect(goPage).toHaveBeenCalledWith({ page: 'character', pane: 'voice', row: 'voice_openai_voice', focus: 'set-voice_openai_voice' });
    cleanup();
    diag = { ...DIAG_STATE, connections: { ...WIRE_DIAG_CONNECTIONS, tts: { ...WIRE_TTS.ready, provider: 'openai-speech' } } };
    draw({ ...ALL_OFF, tts_openai: { ...OFF, mode: 'url', url: 'https://api.example.com' } }, NONE);
    expect(within(card(VOICE)).queryByRole('button', { name: '选择音色' })).toBeNull();
  });

  it('holds a switch of interface for 应用, then says 重启后台服务后生效 in place of the lamp and the test until the backend restarts', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'gsv_api' } };
    diag = { ...DIAG_STATE, connections: { ...WIRE_DIAG_CONNECTIONS, tts: WIRE_TTS.ready } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    draw({ ...ALL_OFF, tts_api: { ...OFF, mode: 'url', url: 'http://127.0.0.1:9880' }, tts_openai: { ...OFF, mode: 'url', url: 'http://127.0.0.1:8880' } }, NONE);
    expect(providerLamp('gsv')).toBe('就绪');
    await click(within(within(card(VOICE)).getByRole('grid', { name: '语音合成接口' })).getByRole('radio', { name: 'OpenAI 兼容接口' }));
    expect(save).not.toHaveBeenCalled();
    // The running engine is still GPT-SoVITS: neither its 就绪 nor a test of it may show under the interface not applied.
    expect(providerLamp('openai')).toBe('未应用 │ 点击底部「应用」后切换');
    expect(within(within(card(VOICE)).getByRole('group', { name: '测试连接' })).getByRole('button', { name: '测试' }).getAttribute('aria-disabled')).toBe('true');
    expect(within(card(VOICE)).getByRole('group', { name: 'API Key' }).textContent).not.toContain('API Key 已保存');
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('未应用 1 项');
    await apply();
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'openai_speech' });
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

  it('says a mocap service whose feature is turned on but not yet running waits for the restart, not that the feature is off', () => {
    pluginsReset();
    native = { ...native, saved: { ...native.saved, [pluginKey('motion_capture')]: true } };
    draw({ ...ALL_OFF, mocap: { ...OFF, mode: 'app', url: 'http://127.0.0.1:48840' } }, NONE);
    expect(lamp('动捕服务')).toBe('重启后台服务后生效');
  });

  it('the voice service with the voice plug-in off offers no start, stop or restart and no run lamp', () => {
    setPlugins({ [pluginKey('voice')]: false });
    draw(MIXED, MIXED_RT);
    const tts = head(VOICE);
    for (const name of [`启动${SYNC}`, `停止${SYNC}`, `重启${SYNC}`]) expect(within(tts).queryByRole('button', { name })).toBeNull();
    expect(within(tts).queryByText('运行中')).toBeNull();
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

  it('gives the model service address a column wide enough for a whole URL, and the ssh host the usual one', async () => {
    await bridge().services.save('llm', { ...OFF, mode: 'ssh', url: 'http://127.0.0.1:48932/v1', ssh_host: 'gpu-box', start_script: '/srv/llm.sh' });
    await mount();
    const wide = (name: string) => screen.getByRole('textbox', { name: `${LLM} ${name}` }).closest('[class*="wideField"]');
    expect(wide('地址')).not.toBeNull();
    expect(wide('SSH 主机')).toBeNull();
  });

  it('selects the whole model service address when clicked into, so typing replaces it', async () => {
    await bridge().services.save('llm', { ...OFF, mode: 'url', url: 'http://127.0.0.1:48932/v1' });
    await mount();
    const url = screen.getByRole('textbox', { name: `${LLM} 地址` }) as HTMLInputElement;
    fireEvent.mouseDown(url);
    act(() => url.focus());
    fireEvent.mouseUp(url);
    fireEvent.click(url);
    expect([url.selectionStart, url.selectionEnd]).toEqual([0, url.value.length]);
  });

  it('saves an OpenAI 兼容接口 address typed with the /v1 a provider gives without it, as agentd adds /v1 itself', async () => {
    native = { ...native, saved: { ...native.saved, voiceProvider: 'openai_speech' } };
    await bridge().services.save('tts_openai', { ...OFF, mode: 'url', url: 'http://127.0.0.1:8880' });
    const save = vi.spyOn(bridge().services, 'save');
    await mount();
    for (const typed of ['https://api.example.com/v1', 'https://api.example.com/v1/']) {
      type('OpenAI 兼容接口 地址', typed);
      await apply();
      expect(save, typed).toHaveBeenLastCalledWith('tts_openai', { ...OFF, mode: 'url', url: 'https://api.example.com' });
      expect((screen.getByRole('textbox', { name: 'OpenAI 兼容接口 地址' }) as HTMLInputElement).value, typed).toBe('https://api.example.com');
    }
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
    // Once the field is changed, the refusal no longer describes it.
    type(`${LLM} 地址`, 'https://llm.example:8000/v1');
    expect(screen.getByRole('textbox', { name: `${LLM} 地址` }).getAttribute('aria-invalid')).not.toBe('true');
    expect(within(card(LLM)).getByRole('group', { name: '地址' }).textContent).not.toContain(message);
  });

  it('refuses an http model address outside this computer and the local network itself, in words without the service id', async () => {
    const save = vi.spyOn(bridge().services, 'save');
    await mount();
    await applyLlmUrl('http://llm.example:8000/v1');
    expect(save).not.toHaveBeenCalled();
    const said = within(card(LLM)).getByRole('group', { name: '地址' }).textContent;
    expect(said).toContain('https://');
    expect(said).not.toContain('llm');
    expect(screen.getByRole('textbox', { name: `${LLM} 地址` }).getAttribute('aria-invalid')).toBe('true');
  });

  it('asks a model run on this computer for a loopback address, not for https', async () => {
    await mount();
    await pick(LLM, '本机命令');
    type(`${LLM} 地址`, 'http://llm.example:8000/v1');
    const said = within(card(LLM)).getByRole('group', { name: '地址' }).textContent;
    expect(said).toContain('本地或 SSH 模式须填写回环地址与端口号');
    expect(said).not.toContain('https://');
  });

  it('disk_full: says the disk is full and what to do, and keeps the draft', async () => {
    vi.spyOn(bridge().services, 'save').mockResolvedValue({ ok: false, error: 'disk_full', message: 'ENOSPC: no space left on device' } as never);
    await mount();
    await applyLlmUrl('https://llm.example:8000/v1');
    expect(toast()).toMatch(new RegExp(`^未能保存${LLM}：磁盘空间不足，这次修改没有保存.*腾出一些空间后再试`));
    expect(head(LLM).textContent).toContain('未应用');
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
    stop.mockResolvedValueOnce({ ok: false, error: 'stop_failed', line: null });
    await click(within(tts).getByRole('button', { name: `停止${SYNC}` }));
    expect(toast()).toBe(`未能停止${SYNC}：原因未知。请重试；仍失败时在「设置 › 关于」复制诊断信息`);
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

  it('says a start is under way until it ends', async () => {
    await bridge().services.save('motion', { mode: 'local', url: 'http://127.0.0.1:7860', ssh_host: '', start_script: '', command: ['run'], cwd: '' });
    const runtime = bridge().app.runtime.bind(bridge().app);
    vi.spyOn(bridge().app, 'runtime').mockImplementation(async () => {
      const r = await runtime();
      return { ...r, services: { ...r.services, motion: { mode: 'local', state: { kind: 'stopped' }, pid: null, detail: null, reachable: null } } };
    });
    let started: (r: { ok: true; line: null }) => void = () => {};
    vi.spyOn(bridge().services, 'start').mockImplementation(() => new Promise((r) => (started = r)));
    await mount();
    const motion = await vi.waitFor(() => within(head('动作生成服务')).getByRole('button', { name: '启动动作生成服务' }));
    await click(motion);
    expect(toast()).toBe('正在启动动作生成服务，请稍候');
    await act(async () => started({ ok: true, line: null }));
    expect(toast()).toBe('已启动动作生成服务');
  });

  it('on 应用内置 with no built-in mocap version for this computer, the mocap card\'s 测试 says to connect another service, not to install', async () => {
    const request = bridge().agentd.request.bind(bridge().agentd);
    const unpublished: WireComponents['index'] = { state: 'failed', reason: 'unpublished', at: null, url_set: true };
    const noEntry: WireComponents['index'] = { state: 'ready', reason: null, at: '2026-12-04T03:20:00Z', url_set: true };
    for (const index of [unpublished, noEntry]) {
      vi.spyOn(bridge().agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/mocap/health') return { status: 200, body: { ok: false, configured: false, reason: 'no_service' } } as never;
        const r = await request(method, path, body);
        if (path !== '/components') return r;
        const b = r.body as WireComponents;
        return { ...r, body: { ...b, index, available: b.available.filter((e) => e.id !== 'service.mocap') } } as never;
      });
      await mount();
      const row = () => card('动捕服务').querySelector<HTMLElement>('[data-row="svc_mocap_test"]')!;
      await within(card('动捕服务')).findByText(/内置组件还没有发布适合这台电脑的版本/);
      const test = within(row()).getByRole('button', { name: '测试' });
      await waitFor(() => expect(test.getAttribute('aria-disabled')).toBeNull());
      await click(test);
      await waitFor(() => expect(row().textContent, index.state).toContain('选「地址」「SSH」或「本机命令」'));
      expect(row().textContent, index.state).not.toContain('安装');
      cleanup();
    }
  });
});
