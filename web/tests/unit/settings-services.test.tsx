import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeService } from '../../src/bridge/runtimeSnapshot';
import { demoNative } from '../../src/mock/settings';
import type { Native } from '../../src/pages/settings/native';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import { ServiceCards, useServices } from '../../src/pages/settings/groups/ServicesData';
import { ttsText } from '../../src/domain/voiceState';
import { labelOf } from '../../src/pages/settings/registry';
import { VoiceRows } from '../../src/pages/settings/groups/Speak';
import { diagView } from '../../src/pages/settings/diag';
import { pluginKey } from '../../src/shell/plugins';
import { voiceTestFailure } from '../../src/pages/settings/testFailure';
import { applyService, type ServiceDraft } from '../../src/pages/settings/servicesDraft';
import { SRowCompactScope } from '../../src/ui';
import { pluginsOn, pluginsReset } from './plugins';
import { FeatureRows, SettingsHost } from './settingsHarness';
import type { ServiceId, ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

const OFF: ServiceRecord = { mode: 'off', url: '', command: [], cwd: '' };
const ALL_OFF: Record<ServiceId, ServiceRecord> = { tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
const NONE: Record<ServiceId, RuntimeService | null> = { tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };
const url = (at: string): ServiceRecord => ({ ...OFF, mode: 'url', url: at });
const VOICE = '语音合成';

let native: Native;
const bridge = () => window.agenticComplex!;
const voice = (voiceProvider: string) => (native = { ...native, saved: { ...native.saved, voiceProvider } });

function draw(children: ReactNode) {
  render(
    <SettingsHost native={native}>
      {children}
    </SettingsHost>,
  );
}
const drawCards = (records: Partial<Record<ServiceId, ServiceRecord>>) =>
  draw(<ServicesGroup ids={['tts', 'motion', 'mocap']} records={{ ...ALL_OFF, ...records }} runtimes={NONE} onRun={vi.fn()} disabled={false} />);

const card = (name: string) => screen.getByRole('region', { name });
const inRow = (name: string, row: string) => within(within(card(name)).getByRole('group', { name: row }));
const secret = (name: string, label: string) => within(card(name)).getByLabelText(label, { selector: 'input' }) as HTMLInputElement;
const type = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const click = (el: Element) => act(async () => void fireEvent.click(el));
const saveIn = (name: string, row = '地址') => click(inRow(name, row).getByRole('button', { name: '保存' }));
const pickInterface = async (name: string) => {
  await click(within(card(VOICE)).getByRole('button', { name: '语音合成接口' }));
  await click(screen.getByRole('option', { name }));
};
const pickMode = (iface: string, name: string) => click(within(within(card(VOICE)).getByRole('radiogroup', { name: `${iface} 运行方式` })).getByRole('radio', { name }));

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative();
  pluginsOn();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  localStorage.clear();
  delete window.agenticComplex;
});

it.each([
  ['engine_failed:crash_loop: server_exited: 1', '语音引擎异常'], ['engine_broke', '语音引擎中断'], ['base_not_ready', '语音底模未就绪'],
  ['invalid_token', '令牌无效'], ['unreachable', '无法连接'], ['http_500', '服务返回状态码 500'], ['unsupported:no_api_voice', '尚未填写声线'],
])('a voice test that fails with %s says %s', (reason, said) => expect(voiceTestFailure(reason)).toBe(said));

it.each([['disk_space', '底模下载失败：磁盘空间不足'], ['error:KeyError', '底模下载失败']])('a base model that failed with %s says %s', (reason, said) => expect(ttsText(`base_failed:${reason}`)).toBe(said));

describe('what a service record may hold', () => {
  const draft = (over: Partial<ServiceDraft>): ServiceDraft => ({ mode: 'url', url: '', command: '', cwd: '', ...over });

  it('refuses an address that would carry a password, run a command for another machine or send text and keys in the clear', async () => {
    const save = vi.spyOn(bridge().services, 'save');
    for (const [id, d] of [
      ['tts_api', { url: 'http://me:pw@127.0.0.1:9880' }],
      ['tts_api', { url: 'http://127.0.0.1:9880/?key=1' }],
      ['motion', { mode: 'local', url: 'http://gpu-box:7860', command: 'run' }],
      ['motion', { mode: 'local', url: 'http://127.0.0.1:7860', command: '"" run' }],
      ['llm', { url: 'http://llm.example:8000/v1' }],
      ['motion', { url: 'http://gpu.example:48830' }],
      ['mocap', { url: 'http://gpu.example:48840' }],
      ['tts_openai', { url: 'http://api.example.com' }],
      ['motion', { url: '' }],
    ] as Array<[ServiceId, Partial<ServiceDraft>]>)
      expect((await applyService(id, draft(d))).ok, JSON.stringify(d)).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('names what is wrong with an address: how it starts, or a port no computer has', async () => {
    const why = async (at: string) => ((await applyService('llm', draft({ url: at }))) as { message: string }).message;
    expect(await why('ftp://127.0.0.1/v1')).toContain('http:// 或 https:// 开头');
    expect(await why('http://127.0.0.1:99999/v1')).toMatch(/端口/);
    expect(await why('http://127.0.0.1:99999/v1')).not.toContain('开头');
  });

  it('saves the command as argv, and cleans pasted service addresses, cwd, and smart-quoted commands', async () => {
    const save = vi.spyOn(bridge().services, 'save');
    await applyService('motion', draft({
      mode: 'local',
      url: '127.0.0.1:7860/',
      command: `  ./run.sh   --dir “/a b/c”  ‘say "hi"’ "" `,
      cwd: ' "/opt/motion" ',
    }));
    expect(save).toHaveBeenLastCalledWith('motion', expect.objectContaining({
      url: 'http://127.0.0.1:7860',
      command: ['./run.sh', '--dir', '/a b/c', 'say "hi"', ''],
      cwd: '/opt/motion',
    }));
    await applyService('tts_openai', draft({ url: 'https://api.example.com/v1/audio/speech' }));
    expect(save).toHaveBeenLastCalledWith('tts_openai', url('https://api.example.com'));
  });
});

it('a voice reconnect under way stays shown while another diagnostic is read, and its answer is kept', async () => {
  let answer = () => {};
  const asked = bridge().agentd.request;
  vi.spyOn(bridge().agentd, 'request').mockImplementation((...a) => a[1] !== '/voice/reset' ? asked(...a)
    : new Promise((done) => (answer = () => done({ status: 200, body: { tts: { provider: 'gsv-api', state: 'ready', reason: null } } } as never))));
  const page = () => <SettingsHost native={native} diag={{ ...diagView(null), voice: { state: 'unreachable', reason: null } }}><VoiceRows talk={null}>{null}</VoiceRows></SettingsHost>;
  const { rerender } = render(page());
  const row = () => document.getElementById('set-tts')!.textContent;
  await click(screen.getByRole('button', { name: '重新连接' }));
  rerender(page());
  expect(row()).toContain('检测中');
  await act(async () => answer());
  expect(row()).toContain('就绪');
});

describe('service cards', () => {
  it("hold a card's token or key while its address is typed and not saved, so a secret is never saved for the address that runs", async () => {
    voice('gsv_api');
    const request = vi.spyOn(bridge().agentd, 'request');
    drawCards({ tts_api: url('http://127.0.0.1:9880'), motion: url('http://127.0.0.1:7860') });
    await act(async () => {});
    const rows = [
      [VOICE, '令牌', '令牌', 'GPT-SoVITS 接口 地址'],
      ['动作生成服务', '令牌', '动作生成服务令牌', '动作生成服务 地址'],
    ] as const;
    request.mockClear();
    for (const [name, row, field, address] of rows) {
      type(secret(name, field), 'secret-0123456789');
      const save = () => inRow(name, row).getByRole('button', { name: '保存' });
      expect(save().getAttribute('aria-disabled'), name).toBeNull();
      type(screen.getByRole('textbox', { name: address }), 'http://127.0.0.1:9999');
      await click(save());
    }
    expect(request.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
  });

  it('offer the component of a built-in service in place of an address and a token', async () => {
    draw(<FeatureRows />);
    for (const [component, name] of [['动作组件', '动作生成服务'], ['动捕组件', '动捕服务']] as const) {
      const row = await screen.findByRole('group', { name: component });
      expect(within(row).getByRole('button', { name: `安装${component}` })).toBeTruthy();
      expect(screen.queryByLabelText(`${name}令牌`)).toBeNull();
      expect(screen.queryByRole('textbox', { name: `${name} 地址` })).toBeNull();
    }
    expect(screen.getByRole('group', { name: '对话实时动作生成' }).textContent).toContain('需先在上方安装动作组件');
  });

  it('says on its token row that motion capture, saved on, does not run yet', async () => {
    pluginsOn('motion_generation');
    native = { ...native, saved: { ...native.saved, [pluginKey('motion_capture')]: true } };
    drawCards({ mocap: url('http://127.0.0.1:7870') });
    expect(document.getElementById('set-mocapToken')!.textContent).toContain('视频动捕未开启');
  });

  it('恢复默认 also takes back a number that was refused', async () => {
    drawCards({ motion: url('http://127.0.0.1:7860') });
    const field = await within(card('动作生成服务')).findByRole('spinbutton', { name: labelOf('motionSteps') }) as HTMLInputElement;
    await waitFor(() => expect(field.disabled).toBe(false));
    const first = field.value;
    fireEvent.change(field, { target: { value: '99999' } });
    await act(async () => void fireEvent.blur(field));
    expect(field.value).toBe('99999');
    await click(within(card('动作生成服务')).getByRole('button', { name: '恢复默认' }));
    expect(field.value).toBe(first);
  });

  it('saves a voice token for the interface shown, and does not carry a typed one to another', async () => {
    voice('breeze_api');
    const request = vi.spyOn(bridge().agentd, 'request');
    drawCards({ tts_breeze: url('http://10.0.0.5:8090'), tts_openai: url('http://127.0.0.1:8880') });
    type(secret(VOICE, '令牌'), 'b-token');
    await pickInterface('OpenAI 兼容接口');
    expect(secret(VOICE, 'API Key').value).toBe('');
    await pickInterface('Breeze');
    type(secret(VOICE, '令牌'), 'b-token');
    await click(inRow(VOICE, '令牌').getByRole('button', { name: '保存' }));
    expect(request.mock.calls.filter((c) => c[1] === '/voice/token').map((c) => c[2])).toEqual([{ token: 'b-token', service: 'tts_breeze' }]);
  });

  it('saves a service before the voice interface that needs it, and keeps what was typed when it is refused', async () => {
    voice('gsv_cpp');
    const order: unknown[] = [];
    const save = vi.spyOn(bridge().settings, 'save').mockImplementation(async (v) => (order.push(v), { restart: 'none', values: {}, notApplied: [] }));
    const services = vi.spyOn(bridge().services, 'save').mockImplementation(async (id) => (order.push(id), { ok: true }));
    services.mockResolvedValueOnce({ ok: false, error: 'write_failed', message: '磁盘已满' });
    drawCards({});
    await pickMode('GPT-SoVITS 接口', '地址');
    const address = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'GPT-SoVITS 接口 地址' });
    type(address(), 'http://10.0.0.5:9880');
    expect(services).not.toHaveBeenCalled();
    await saveIn(VOICE);
    expect(save).not.toHaveBeenCalled();
    expect(address().value).toBe('http://10.0.0.5:9880');
    await saveIn(VOICE);
    expect(services).toHaveBeenLastCalledWith('tts_api', url('http://10.0.0.5:9880'));
    expect(order).toEqual(['tts_api', { voiceProvider: 'gsv_api' }]);
  });

  it('switches at once to an interface that needs nothing more', async () => {
    voice('gsv_api');
    const save = vi.spyOn(bridge().settings, 'save');
    drawCards({ tts_api: url('http://127.0.0.1:9880'), tts_openai: url('http://127.0.0.1:8880') });
    await pickInterface('OpenAI 兼容接口');
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'openai_speech' });
  });

  it('runs a command at the address once 高级 turns it on, and only then', async () => {
    const save = vi.spyOn(bridge().services, 'save');
    drawCards({ motion: url('http://127.0.0.1:7860') });
    const motion = within(card('动作生成服务'));
    expect(motion.queryByRole('switch', { name: '动作生成服务 本机命令' })).toBeNull();
    await click(motion.getByRole('button', { name: '高级' }));
    await click(motion.getByRole('switch', { name: '动作生成服务 本机命令' }));
    type(motion.getByRole('textbox', { name: '动作生成服务 命令' }), './run.sh --fast');
    await saveIn('动作生成服务');
    expect(save).toHaveBeenLastCalledWith('motion', { mode: 'local', url: 'http://127.0.0.1:7860', command: ['./run.sh', '--fast'], cwd: '' });
  });

  it('goes back to an interface whose command was saved without changing its record', async () => {
    voice('gsv_cpp');
    const services = vi.spyOn(bridge().services, 'save');
    const save = vi.spyOn(bridge().settings, 'save');
    drawCards({ tts_api: { ...url('http://127.0.0.1:9880'), mode: 'local', command: ['serve'] } });
    await pickMode('GPT-SoVITS 接口', '地址');
    expect(save).toHaveBeenLastCalledWith({ voiceProvider: 'gsv_api' });
    expect(services).not.toHaveBeenCalled();
  });

  it('takes an address again for an interface with no other way to run, after its own was removed', async () => {
    voice('openai_speech');
    const services = vi.spyOn(bridge().services, 'save');
    drawCards({});
    type(screen.getByRole('textbox', { name: 'OpenAI 兼容接口 地址' }), 'https://api.example.com');
    await saveIn(VOICE);
    expect(services).toHaveBeenLastCalledWith('tts_openai', url('https://api.example.com'));
  });

  it('says which credentials are deleted or kept before disconnecting a service', async () => {
    voice('openai_speech');
    const services = vi.spyOn(bridge().services, 'save');
    const motion = url('http://127.0.0.1:7860'), mocap = url('http://127.0.0.1:48840');
    drawCards({ tts_openai: url('http://127.0.0.1:48931'), motion, mocap });
    const confirm = async (key: string) => click(within(screen.getByRole('alertdialog')).getByRole('button', { name: key }));
    await click(inRow(VOICE, '地址').getByRole('button', { name: '移除' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('API Key 会一并删除');
    await confirm('取消');
    expect(services).not.toHaveBeenCalled();
    await click(inRow(VOICE, '地址').getByRole('button', { name: '移除' }));
    await confirm('断开');
    expect(services).toHaveBeenLastCalledWith('tts_openai', OFF);
    for (const [id, name, option, mode, record] of [
      ['motion', '动作生成服务', '关闭', 'off', motion],
      ['mocap', '动捕服务', '应用内置', 'app', mocap],
    ] as const) {
      await click(within(card(name)).getByRole('radio', { name: option }));
      expect(screen.getByRole('alertdialog').textContent).toContain('断开后仍会保留');
      expect(services).not.toHaveBeenCalledWith(id, expect.anything());
      await confirm('断开');
      expect(services).toHaveBeenLastCalledWith(id, { ...record, mode });
    }
  });

  it('says the token was cleared when the address it was saved for changed', async () => {
    voice('gsv_api');
    vi.spyOn(bridge().services, 'save').mockResolvedValue({ ok: true, ttsTokenCleared: true });
    drawCards({ tts_api: url('http://127.0.0.1:9880') });
    type(screen.getByRole('textbox', { name: 'GPT-SoVITS 接口 地址' }), 'http://10.0.0.5:9880');
    await saveIn(VOICE);
    expect(screen.getByText('GPT-SoVITS 接口地址已更改，原有令牌已清除，请在「功能 › 语音」中重新保存令牌')).toBeTruthy();
  });

  it('starts and restarts the service its key names', async () => {
    voice('gsv_api');
    const { services, app } = bridge();
    await services.save('tts_api', { ...OFF, mode: 'local', url: 'http://127.0.0.1:9880', command: ['serve'] });
    await services.save('motion', { ...OFF, mode: 'local', url: 'http://127.0.0.1:7860', command: ['run'] });
    const r = await app.runtime();
    const snap: typeof r = { ...r, services: { ...r.services, motion: { mode: 'local', state: { kind: 'stopped' }, pid: null, detail: null, reachable: null } } };
    vi.spyOn(app, 'onRuntime').mockImplementation((cb) => (cb(snap), () => {}));
    const start = vi.spyOn(services, 'start');
    const restart = vi.spyOn(services, 'restart');
    function Cards() {
      return <SRowCompactScope><ServiceCards s={useServices()} ids={['tts', 'motion']} /></SRowCompactScope>;
    }
    draw(<Cards />);
    await click(await screen.findByRole('button', { name: '重启 GPT-SoVITS 接口' }));
    await click(await screen.findByRole('button', { name: '启动动作生成服务' }));
    expect(restart.mock.calls).toEqual([['tts_api']]);
    expect(start.mock.calls).toEqual([['motion']]);
  });

  it('stops a running service, and says so when it did not stop', async () => {
    voice('gsv_api');
    await bridge().services.save('tts_api', { ...OFF, mode: 'local', url: 'http://127.0.0.1:9880', command: ['serve'] });
    const stop = vi.spyOn(bridge().services, 'stop').mockResolvedValue({ ok: false, error: 'not_supervised' });
    function Cards() {
      return <SRowCompactScope><ServiceCards s={useServices()} ids={['tts']} /></SRowCompactScope>;
    }
    draw(<Cards />);
    await click(await waitFor(() => screen.getByRole('button', { name: '停止 GPT-SoVITS 接口' })));
    expect(stop).toHaveBeenCalledWith('tts_api');
    expect(screen.getByText('未能停止 GPT-SoVITS 接口', { exact: false })).toBeTruthy();
  });
});

it('a reconnect that is still checking when answered leaves the state agentd tells', async () => {
  const asked = bridge().agentd.request;
  vi.spyOn(bridge().agentd, 'request').mockImplementation((...a) => a[1] !== '/voice/reset' ? asked(...a)
    : Promise.resolve({ status: 200, body: { tts: { provider: 'local-gsv', state: 'probing', reason: null } } } as never));
  render(<SettingsHost native={native} diag={{ ...diagView(null), voice: { state: 'cold', reason: null } }}><VoiceRows talk={null}>{null}</VoiceRows></SettingsHost>);
  const row = () => document.getElementById('set-tts')!.textContent;
  const before = row();
  await click(screen.getByRole('button', { name: '重新连接' }));
  expect(row()).toBe(before);
});
