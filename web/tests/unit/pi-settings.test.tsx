import type { ReactNode } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import i18n from '../../src/i18n';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView } from '../../src/pages/settings/ctx';
import { LiveScreen } from '../../src/pages/settings/groups/LiveScreen';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { LlmSecretRows } from '../../src/pages/settings/groups/ServiceSecrets';
import type { ModelInit } from '../../src/pages/settings/model';
import { searchSettings } from '../../src/pages/settings/registry';
import { CATALOG } from '../../src/mock/fixtures/modelSettings';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { PLUGIN_TABLE_KEY } from '../../src/shell/pluginTable';
import { isDisabled } from './dom';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

type Loaded = { native: Native; runtime: WireRuntimePublic; models: WireModelSettings };

async function load(): Promise<Loaded> {
  const get = async <T,>(p: string) => (await window.agenticComplex!.agentd.request<T>('GET', p)).body as T;
  return { native: await demoNative(null), runtime: await get<WireRuntimePublic>('/character/runtime'), models: await get<WireModelSettings>('/model/settings') };
}

function Harness({ d, init, goRow, children }: { d: Loaded; init?: ModelInit; goRow?: (id: string) => void; children: ReactNode }) {
  return (
    <SettingsHost native={d.native} runtime={runtimeView(d.runtime)} models={d.models} init={init} goRow={goRow}>
      {children}
    </SettingsHost>
  );
}

let d: Loaded;
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(async () => {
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
const settle = () => act(async () => {});
const sent = (method: string, path: string) => request.mock.calls.find((c) => c[0] === method && c[1] === path)?.[2];
const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement | null;
const options = async (select: string) => {
  await click(screen.getByRole('button', { name: select }));
  return within(screen.getByRole('listbox', { name: select })).getAllByRole('option').map((o) => o.textContent);
};
const pi = (over: Partial<WireRuntimePublic> = {}): Loaded => ({ ...d, runtime: { ...d.runtime, backend: 'pi', runtime_source: 'bundled', ...over } });
const compatible = (base_url: string): WireModelSettings => ({ ...d.models, provider: 'compatible', backends: { ...d.models.backends, compatible: { ...d.models.backends.compatible, base_url } } });

describe('实时桌面协作', () => {
  beforeEach(() => { d.models = structuredClone(d.models); });

  const input = () => screen.getByLabelText('OpenAI API Key', { selector: 'input' });
  const button = (name: string) => screen.getByRole('button', { name });
  const save = async (key: string) => {
    await waitFor(() => expect(isDisabled(input())).toBe(false));
    fireEvent.change(input(), { target: { value: key } });
    await click(button('保存'));
    await screen.findByRole('button', { name: '替换' });
  };

  it('saves a dedicated secret with subscription-only chat and no model settings loaded', async () => {
    render(<SettingsHost models={null}><LiveScreen /></SettingsHost>);
    expect(isDisabled(button('开始协作'))).toBe(true);
    expect(input().getAttribute('type')).toBe('password');
    await save(' mock-credential ');
    expect(sent('POST', '/live/key')).toEqual({ api_key: 'mock-credential' });
    expect(request.mock.calls.some(([, path]) => ['/model/settings', '/live/start', '/live/test'].includes(path))).toBe(false);
    expect(isDisabled(button('测试连接'))).toBe(false);
    expect(isDisabled(button('开始协作'))).toBe(false);
    expect(document.body.textContent).not.toContain('mock-credential');
  });

  it('reads the feature cards again once a key is saved, so 实时屏幕 no longer says its key is missing', async () => {
    let client: QueryClient | undefined;
    const Grab = () => ((client = useQueryClient()), null);
    render(<Harness d={d}><Grab /><LiveScreen /></Harness>);
    const table = [...PLUGIN_TABLE_KEY, 'switches'];
    client!.setQueryData(table, []);
    await save('test-live-key');
    expect(client!.getQueryState(table)?.isInvalidated).toBe(true);
  });

  it('keeps the independent key editor even when the chat endpoint is custom and has a key', async () => {
    d.models.backends.openai.base_url = 'https://example.org/v1';
    d.models.backends.openai.has_key = true;
    render(<Harness d={d}><LiveScreen /></Harness>);
    await waitFor(() => expect(isDisabled(input())).toBe(false));
    expect(isDisabled(button('开始协作'))).toBe(true);
    await save('test-live-key');
    await click(button('替换'));
    expect((input() as HTMLInputElement).value).toBe('');
    expect(isDisabled(button('测试连接'))).toBe(true);
    expect(isDisabled(button('开始协作'))).toBe(true);
    await click(button('取消'));
    expect(isDisabled(button('测试连接'))).toBe(false);
    await click(button('替换'));
    await save('second-live-key');
    await click(button('移除'));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('其他模型和订阅账号不受影响');
    await click(within(dialog).getByRole('button', { name: '移除' }));
    await waitFor(() => expect(isDisabled(button('开始协作'))).toBe(true));
    expect(request.mock.calls.filter(([m, path]) => m === 'POST' && path === '/live/key').map(c => c[2]))
      .toEqual([{ api_key: 'test-live-key' }, { api_key: 'second-live-key' }, { clear_key: true }]);
    expect(request.mock.calls.some(([, path]) => path === '/model/settings')).toBe(false);
  });

  it('tests only on explicit request, then starts through the host and stops sharing separately', async () => {
    let on = false;
    // The host's start runs its first-start notice and grant checks before agentd's /live/start.
    const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockImplementation(async (name, arg) => { if (name === 'collaborate') on = arg !== 'stop'; });
    request.mockImplementation(async (_, path) => {
      if (path === '/live/key') return { status: 200, body: { has_key: true } };
      if (path === '/live/test') return { status: 200, body: { ok: true } };
      return { status: 200, body: { on, receiving: false, ended: null } };
    });
    render(<Harness d={d}><LiveScreen /></Harness>);
    await screen.findByRole('button', { name: '替换' });
    expect(request.mock.calls.some(([m]) => m === 'POST')).toBe(false);
    await click(button('测试连接'));
    expect(screen.getByText('连接成功，未开始协作。')).toBeTruthy();
    expect(on).toBe(false);
    const match = screen.getByRole('radio', { name: '融入页面' });
    await click(match);
    await waitFor(() => expect(match.getAttribute('aria-checked')).toBe('true'));
    // 协作范围 is a saved setting: the display under the pointer until another is chosen.
    expect(screen.getByRole('radio', { name: '鼠标所在的屏幕' }).getAttribute('aria-checked')).toBe('true');
    const current = screen.getByRole('radio', { name: '当前窗口' });
    await click(current);
    await waitFor(() => expect(current.getAttribute('aria-checked')).toBe('true'));
    await click(screen.getByText('视频'));
    await click(button('开始协作'));
    expect(on).toBe(true);
    expect(isDisabled(match)).toBe(true);
    expect(action.mock.calls).toEqual([['collaborate', '{"fps":30,"video":true}']]);
    expect(sent('POST', '/live/start')).toBeUndefined();
    expect(isDisabled(button('测试连接'))).toBe(true);
    await click(button('结束协作'));
    expect(on).toBe(false);
  });

  it('stops a start still pending through the host, so the start that returns later does not show sharing', async () => {
    let on = false;
    let release = () => {};
    const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockImplementation((_, arg) =>
      arg === 'stop' ? Promise.resolve() : new Promise<void>(resolve => { release = () => { on = true; resolve(); }; }));
    request.mockImplementation(async (_, path) => {
      if (path === '/live/key') return { status: 200, body: { has_key: true } };
      return { status: 200, body: { on, receiving: false, ended: null } };
    });
    render(<Harness d={d}><LiveScreen /></Harness>);
    await screen.findByRole('button', { name: '替换' });
    await click(button('开始协作'));
    await click(button('结束协作'));
    expect(action.mock.calls).toEqual([['collaborate', '{"fps":30,"video":false}'], ['collaborate', 'stop']]);
    expect(sent('POST', '/live/stop')).toBeUndefined();
    await act(async () => release());
    expect(screen.getByRole('button', { name: '开始协作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '结束协作' })).toBeNull();
  });

  it('keeps 结束协作 when the stop returned but sharing is still on', async () => {
    vi.spyOn(window.agenticComplex!.desktop, 'action').mockResolvedValue(undefined);
    request.mockImplementation(async (_, path) => {
      if (path === '/live/key') return { status: 200, body: { has_key: true } };
      return { status: 200, body: { on: true, receiving: true, ended: null } };
    });
    render(<Harness d={d}><LiveScreen /></Harness>);
    await screen.findByRole('button', { name: '替换' });
    await click(button('结束协作'));
    expect(screen.getByRole('button', { name: '结束协作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '开始协作' })).toBeNull();
  });
});

describe('测试连接 result', () => {
  it('clears the result once another saved service is in use', async () => {
    const ui = render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    ui.rerender(<Harness d={{ ...d, models: { ...d.models, provider: 'xai' } }}><PiSections /></Harness>);
    await settle();
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it('drops the last result and says it is testing while a test runs', async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    let answer: (r: { status: number; body: unknown }) => void = () => {};
    request.mockImplementationOnce(() => new Promise((ok) => (answer = ok as typeof answer)));
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).not.toContain('已连通');
    expect(row('mtest')?.textContent).toContain('正在测试连接');
    await act(async () => answer({ status: 200, body: { ok: true, kernel: 'pi', provider: 'anthropic', model: 'claude-haiku', elapsed_ms: 300, tokens: null, cost_usd: null } }));
    expect(row('mtest')?.textContent).not.toContain('正在测试连接');
  });

  it("waits for a drafted kernel, runtime provider or compatible address, and clears once the runtime's provider changes", async () => {
    const llm = JSON.stringify({ mode: 'url', url: 'http://127.0.0.1:1234/v1', ssh_host: '', start_script: '', command: '', cwd: '' });
    for (const draft of [{ kernel: 'acp' }, { provider: 'deepseek' }, { svc_llm: llm }, { mainModel: 'claude-sonnet-4-5' }] as Record<string, string>[]) {
      render(<Harness d={{ ...pi(), models: compatible('http://127.0.0.1:11434/v1') }} init={{ draft }}><PiSections /></Harness>);
      expect(within(row('mtest')!).getByRole('button', { name: '测试' }).getAttribute('aria-disabled'), Object.keys(draft)[0]).toBe('true');
      expect(row('mtest')!.textContent).toContain('请先应用上方更改再进行测试');
      cleanup();
    }
    const ui = render(<Harness d={pi()}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    ui.rerender(<Harness d={pi({ provider: 'deepseek' })}><PiSections /></Harness>);
    await settle();
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it("clears the result once the runtime provider's own model is applied", async () => {
    const ui = render(<Harness d={pi({ provider: 'anthropic', model: 'claude-old' })}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    ui.rerender(<Harness d={pi({ provider: 'anthropic', model: 'claude-new' })}><PiSections /></Harness>);
    await settle();
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it('clears the result once the saved service has another default model', async () => {
    const ui = render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    const p = d.models.provider;
    ui.rerender(<Harness d={{ ...d, models: { ...d.models, backends: { ...d.models.backends, [p]: { ...d.models.backends[p], model: 'another-model' } } } }}><PiSections /></Harness>);
    await settle();
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it('clears the result once the key of the saved service is replaced', async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    await click(within(row('apikey')!).getByRole('button', { name: '替换' }));
    fireEvent.change(row('apikey')!.querySelector('input')!, { target: { value: 'sk-another-key' } });
    await click(within(row('apikey')!).getByRole('button', { name: '保存' }));
    await settle();
    expect(sent('POST', '/model/settings')).toMatchObject({ api_key: 'sk-another-key' });
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it('drops a reply that comes back after another service was saved', async () => {
    request.mockRestore();
    const agentd = window.agenticComplex!.agentd;
    const real = agentd.request.bind(agentd);
    let reply = () => {};
    const held = new Promise<void>((res) => { reply = res; });
    request = vi.spyOn(agentd, 'request').mockImplementation(async (m, p, b) => {
      if (p === '/model/test') await held;
      return real(m, p, b);
    });
    const ui = render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    ui.rerender(<Harness d={{ ...d, models: { ...d.models, provider: 'xai' } }}><PiSections /></Harness>);
    await settle();
    await act(async () => reply());
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it("says how many tokens a local model's server holds it with now, and asks for 16384 or more below that", async () => {
    render(<Harness d={pi()}><PiSections /></Harness>);
    const shows = async (served_context_window: number | null) => {
      request.mockImplementationOnce(async () => ({ status: 200, body: { ok: true, kernel: 'pi', provider: 'compatible', model: 'qwen3:8b', elapsed_ms: 300, tokens: null, cost_usd: null, served_context_window } }) as never);
      await click(screen.getByRole('button', { name: '测试' }));
      return row('mtest')!.textContent;
    };
    const small = await shows(4096);
    expect(small).toContain('这个模型现在一次能读 4096 个 token');
    expect(small).toContain('在 Ollama 的设置里把上下文长度调到 16384 或更大');
    const enough = await shows(32768);
    expect(enough).toContain('这个模型现在一次能读 32768 个 token');
    expect(enough).not.toContain('16384');
    const unknown = await shows(null);
    expect(unknown).toContain('已连通');
    expect(unknown).not.toContain('一次能读');
  });
});

describe('模型提供方 before the model settings are read', () => {
  it('marks the choice unread, with no provider card picked and no ChatGPT sign-in', () => {
    render(<SettingsHost native={d.native} runtime={runtimeView(pi().runtime)} models={null}><PiSections /></SettingsHost>);
    expect(within(row('svc')!).queryAllByRole('radio')).toEqual([]);
    expect(row('svc')!.textContent).toContain('未读取');
    expect(row('chatgpt')).toBeNull();
  });

  it('a failed test puts the translated reason in its tag and the service text in a folded 详情 under it', async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    const raw = 'GET https://api.example.com/v1/models: ConnectError: {"error":{"message":"Connection reset by peer"}}';
    request.mockImplementationOnce(async () => ({ status: 502, body: { error: 'provider_unreachable', detail: raw }, error: { code: 'provider_unreachable', detail: raw } }) as never);
    await click(screen.getByRole('button', { name: '测试' }));
    const tag = within(row('mtest')!).getByText(/未能连通/);
    expect(tag.textContent).toBe('未能连通：无法连接模型服务');
    expect(within(row('mtest')!).queryByText(raw)).toBeNull();
    await click(within(row('mtest')!).getByRole('button', { name: /^详情/ }));
    expect(within(row('mtest')!).getByText(raw)).toBeTruthy();
  });

  it("folds the service text of the compatible API card's own failed test under 详情 too", async () => {
    const record = { mode: 'url' as const, url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: [], cwd: '' };
    render(<Harness d={{ ...pi(), models: compatible(record.url) }}><LlmSecretRows pending={false} record={record} /></Harness>);
    const raw = 'compatible/test-error via http://127.0.0.1:11434/v1: 500: {"message":"boom"}';
    request.mockImplementation(async () => ({ status: 502, body: { error: 'provider_unreachable', detail: raw }, error: { code: 'provider_unreachable', detail: raw } }) as never);
    await click(within(row('svc_llm_test')!).getByRole('button', { name: '测试' }));
    expect(within(row('svc_llm_test')!).getByText(/未能连通/).textContent).toBe('未能连通：无法连接模型服务');
    expect(within(row('svc_llm_test')!).queryByText(raw)).toBeNull();
    await click(within(row('svc_llm_test')!).getByRole('button', { name: /^详情/ }));
    expect(within(row('svc_llm_test')!).getByText(raw)).toBeTruthy();
  });

  it('a test whose reply came back malformed or cut off, or failed for a reason the page has no words for, is never called a refused change', async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    const tagFor = async (code: string, detail: string) => {
      request.mockImplementationOnce(async () => ({ status: 400, body: { error: code, detail }, error: { code, detail } }) as never);
      await click(screen.getByRole('button', { name: '测试' }));
      return within(row('mtest')!).getByText(/未能连通/).textContent;
    };
    const garbled = await tagFor('model_error', 'compatible/test-garbled via http://127.0.0.1:48933/v1: Error reading response: malformed server-sent event JSON.');
    expect(garbled).toBe(`未能连通：${i18n.t('settings:api.reason.model_error')}`);
    expect(garbled).toContain('格式');
    for (const code of ['stream_idle_timeout', 'max_turns']) {
      const said = await tagFor(code, 'x');
      expect(said, code).not.toContain('未接受此项修改');
      expect(said, code).toBe(`未能连通：${i18n.t('settings:api.testFailed')}`);
    }
  });
});

describe('刷新列表', () => {
  it('waits while the service choice is an unsaved draft', async () => {
    render(<Harness d={d} init={{ draft: { svc: 'openai' } }}><PiSections /></Harness>);
    const fetch = () => within(row('chatModel')!).getByRole('button', { name: '刷新列表' });
    expect(fetch().getAttribute('aria-disabled')).toBe('true');
    await click(fetch());
    expect(sent('POST', '/model/catalog')).toBeUndefined();
    cleanup();
    render(<Harness d={d}><PiSections /></Harness>);
    expect(fetch().getAttribute('aria-disabled')).toBeNull();
  });

  it('drops a list that comes back after another provider was applied', async () => {
    let answer: (r: { status: number; body: unknown }) => void = () => {};
    const ui = render(<Harness d={{ ...d, models: compatible('http://127.0.0.1:11434/v1') }}><PiSections /></Harness>);
    await settle();
    request.mockImplementationOnce(() => new Promise((ok) => (answer = ok as typeof answer)));
    await click(within(row('chatModel')!).getByRole('button', { name: '刷新列表' }));
    ui.rerender(<Harness d={{ ...d, models: { ...d.models, provider: 'chatgpt' } }}><PiSections /></Harness>);
    await settle();
    await act(async () => answer({ status: 200, body: CATALOG }));
    expect(within(row('chatModel')!).queryByRole('textbox')).not.toBeNull();
    expect(screen.queryByText(/已获取模型列表/)).toBeNull();
  });
});

describe("Pi's model catalog", () => {
  const withModel = (model: string): Loaded => ({ ...d, models: { ...d.models, backends: { ...d.models.backends, anthropic: { ...d.models.backends.anthropic, model } } } });

  it("shows 思考强度 for a thinking model only, with that model's levels, and saves the pick", async () => {
    render(<Harness d={d}><PiSections /><ApplyBar /></Harness>);
    await settle();
    expect(await options('思考强度')).toEqual(['模型默认', '关闭 Off', '最低 Minimal', '低 Low', '中 Medium', '高 High']);
    await click(screen.getByRole('option', { name: '高 High' }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'anthropic', reasoning_effort: 'high' });
    cleanup();
    render(<Harness d={withModel('claude-sonnet-5')}><PiSections /></Harness>);
    await settle();
    expect(await options('思考强度')).toEqual(['模型默认', '关闭 Off', '最低 Minimal', '低 Low', '中 Medium', '高 High', '很高 xHigh', '最高 Max']);
    cleanup();
    render(<Harness d={withModel('claude-instant-2')}><PiSections /></Harness>);
    await settle();
    expect(row('think')).toBeNull();
    expect(row('chatModel')?.textContent).toContain('上下文 100k │ 最大输出 4.1k │ 不计价');
  });
});

describe('the model of a compatible API', () => {
  const caps = (over: Partial<WireModelSettings['backends']['compatible']>): Loaded => {
    const m = compatible('http://127.0.0.1:11434/v1');
    return { ...d, models: { ...m, backends: { ...m.backends, compatible: { ...m.backends.compatible, ...over } } } };
  };

  it('has a 模型能力 group whose rows draft and apply to the compatible connection', async () => {
    render(
      <Harness d={caps({})}>
        <PiSections />
        <ApplyBar />
      </Harness>,
    );
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(row('ctxWindow')!.querySelector('[data-stub="NumberField"]')).not.toBeNull();
    expect(row('ctxWindow')!.querySelector('[data-stub="Stepper"]')).toBeNull();
    await click(screen.getByRole('button', { name: '增加上下文长度' }));
    await click(screen.getByRole('button', { name: '增加最大输出' }));
    await click(screen.getByRole('switch', { name: '图像输入' }));
    await click(screen.getByRole('switch', { name: '思考' }));
    expect(sent('POST', '/model/settings')).toBeUndefined();
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({
      provider: 'compatible',
      context_window: 131072,
      max_output_tokens: 5120,
      supports_images: true,
      reasoning: true,
    });
  });

  it("caps 最大输出 at agentd's 32768", async () => {
    render(
      <Harness d={caps({})}>
        <PiSections />
        <ApplyBar />
      </Harness>,
    );
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const input = row('maxOut')!.querySelector('input') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '65536' } });
    fireEvent.blur(input);
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'compatible', max_output_tokens: 32768 });
  });

  it("drops the compatible connection's drafts when another provider is picked", async () => {
    render(
      <Harness d={caps({})}>
        <PiSections />
        <ApplyBar />
      </Harness>,
    );
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    await click(screen.getByRole('button', { name: '增加最大输出' }));
    await click(screen.getByRole('switch', { name: '图像输入' }));
    await click(screen.getByRole('radio', { name: /^OpenAI API/ }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'openai' });
  });
});

describe('其他（Pi 目录）', () => {
  const other = (pi_provider: string, has_key = false): Loaded => ({
    ...d,
    models: { ...d.models, provider: 'pi_catalog', backends: { ...d.models.backends, pi_catalog: { ...d.models.backends.pi_catalog, pi_provider, has_key } } },
  });

  it("keeps the key in the chosen provider's slot, and has none to fill before a provider is chosen", async () => {
    render(<Harness d={other('')}><PiSections /></Harness>);
    expect((row('apikey')!.querySelector('input[aria-label="API Key"]') as HTMLInputElement).disabled).toBe(true);
    cleanup();
    render(<Harness d={other('groq')}><PiSections /></Harness>);
    fireEvent.change(row('apikey')!.querySelector('input[aria-label="API Key"]')!, { target: { value: 'gsk-0123456789' } });
    await click(within(row('apikey')!).getByRole('button', { name: '保存' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'pi_catalog', pi_provider: 'groq', api_key: 'gsk-0123456789' });
  });

  it("does not call the key of a drafted catalog provider saved by the saved one's key", async () => {
    render(<Harness d={other('openrouter', true)}><PiSections /></Harness>);
    await settle();
    expect(row('apikey')!.textContent).toContain('密钥仅保存于后台服务');
    await click(screen.getByRole('radio', { name: /Groq/ }));
    expect(row('apikey')!.textContent).not.toContain('密钥仅保存于后台服务');
    expect(row('apikey')!.textContent).toContain('请先应用模型提供方的更改');
  });
});

describe('compatible API on this machine', () => {
  it('offers API Key or no key, and no key writes Pi auth_source local_no_auth', async () => {
    render(<Harness d={{ ...pi(), models: compatible('http://127.0.0.1:11434/v1') }}><PiSections /><ApplyBar /></Harness>);
    // The address is the shell's services.llm, a loopback one by default.
    const seg = await within(row('apikey')!).findByRole('radiogroup');
    expect(within(seg).getAllByRole('radio').map((r) => r.textContent)).toEqual(['API Key', '无需密钥']);
    expect(within(seg).getByRole('radio', { name: 'API Key' }).getAttribute('aria-checked')).toBe('true');
    await click(within(seg).getByRole('radio', { name: '无需密钥' }));
    expect(row('apikey')!.querySelector('input[aria-label="API Key"]')).toBeNull();
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ auth_source: 'local_no_auth' });
  });

  it('turns 无需密钥 back to API Key when another provider is picked', async () => {
    render(<Harness d={{ ...pi({ auth_source: 'local_no_auth' }), models: compatible('http://127.0.0.1:11434/v1') }}><PiSections /><ApplyBar /></Harness>);
    await settle();
    await click(screen.getByRole('radio', { name: /^OpenAI API/ }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ auth_source: 'api_key' });
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'openai' });
  });

  it('keeps 无需密钥 and leaves nothing to apply after another provider and back to 兼容 API', async () => {
    render(<Harness d={{ ...pi({ auth_source: 'local_no_auth' }), models: compatible('http://127.0.0.1:11434/v1') }}><PiSections /><ApplyBar /></Harness>);
    await settle();
    await click(screen.getByRole('radio', { name: /^OpenAI API/ }));
    await click(screen.getByRole('radio', { name: /^兼容 API/ }));
    const seg = await within(row('apikey')!).findByRole('radiogroup');
    expect(within(seg).getByRole('radio', { name: '无需密钥' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('button', { name: '应用' })).toBeNull();
  });

  it('offers no key by the address drafted or applied, not by a preset undone', async () => {
    const remote = { mode: 'url' as const, url: 'https://llm.example.com/v1', ssh_host: '', start_script: '', command: [], cwd: '' };
    await window.agenticComplex!.services.save('llm', remote);
    render(<Harness d={{ ...pi(), models: compatible('https://llm.example.com/v1') }}><PiSections /><ApplyBar /></Harness>);
    await settle();
    await click(within(row('svc_llm_presets')!).getByRole('button', { name: '填入 Ollama' }));
    expect(within(row('apikey')!).queryByRole('radiogroup')).not.toBeNull();
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(within(row('apikey')!).queryByRole('radiogroup')).toBeNull();
    cleanup();
    const local = JSON.stringify({ ...remote, url: 'http://127.0.0.1:1234/v1', command: '' });
    render(<Harness d={{ ...pi(), models: compatible('https://llm.example.com/v1') }} init={{ draft: { svc_llm: local } }}><PiSections /><ApplyBar /></Harness>);
    await settle();
    await click(screen.getByRole('button', { name: '应用' }));
    await waitFor(() => expect(within(row('apikey')!).queryByRole('radiogroup')).not.toBeNull());
  });

  it('is found by searching for the local servers it fills in', () => {
    expect(searchSettings('LM Studio').map((r) => r.id)).toContain('svc_llm_presets');
  });

  it('names the local presets and the address they filled in the page language', async () => {
    try {
      await act(() => i18n.changeLanguage('en'));
      render(<Harness d={{ ...pi(), models: compatible('http://127.0.0.1:11434/v1') }}><PiSections /></Harness>);
      const presets = row('svc_llm_presets')!;
      expect(presets.textContent).not.toMatch(/[\u4e00-\u9fff]/);
      await click(within(presets).getByRole('button', { name: 'Use LM Studio' }));
      expect(screen.getByTestId('toast').textContent).toBe('Filled in the local LM Studio address (http://127.0.0.1:1234/v1). Click Apply, then refresh the model list.');
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it("clears the last server's model when a preset moves to another address, and keeps it for the same one", async () => {
    const m = compatible('http://127.0.0.1:11434/v1');
    const models = { ...m, backends: { ...m.backends, compatible: { ...m.backends.compatible, model: 'qwen2.5:7b' } } };
    render(<Harness d={{ ...pi(), models }}><PiSections /></Harness>);
    await settle();
    const model = () => (row('chatModel')!.querySelector('input') as HTMLInputElement).value;
    expect(model()).toBe('qwen2.5:7b');
    await click(within(row('svc_llm_presets')!).getByRole('button', { name: '填入 Ollama' }));
    expect(model()).toBe('qwen2.5:7b');
    expect(screen.getByTestId('toast').textContent).not.toContain('qwen2.5:7b');
    await click(within(row('svc_llm_presets')!).getByRole('button', { name: '填入 LM Studio' }));
    expect(model()).toBe('');
    expect(screen.getByTestId('toast').textContent).toContain('原模型 ID「qwen2.5:7b」已清空');
  });

  it('keeps the plain key row on a remote address or off Pi', async () => {
    const llm = { mode: 'url' as const, url: 'https://llm.example.com/v1', ssh_host: '', start_script: '', command: [], cwd: '' };
    await window.agenticComplex!.services.save('llm', llm);
    render(<Harness d={{ ...pi(), models: compatible('https://llm.example.com/v1') }}><PiSections /></Harness>);
    await act(async () => {});
    expect(within(row('apikey')!).queryByRole('radiogroup')).toBeNull();
    cleanup();
    render(<Harness d={{ ...d, models: compatible('http://localhost:11434/v1') }}><PiSections /></Harness>);
    expect(within(row('apikey')!).queryByRole('radiogroup')).toBeNull();
  });
});

describe('Pi account rows', () => {
  it('picks the provider from provider_profiles and the account source the profile needs', async () => {
    render(<Harness d={pi()}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    expect(row('provider')!.querySelector('input')).toBeNull();
    expect(await options('服务提供方')).toEqual(['默认账号', 'Anthropic API', 'OpenAI API', 'Grok / xAI', 'DeepSeek', '兼容 API']);
    await click(screen.getByRole('option', { name: 'DeepSeek' }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ provider: 'deepseek', auth_source: 'api_key' });
  });

  it("takes the runtime model a service provider of Pi's own needs, and has no such row on the default account", async () => {
    // Pi runs on AI 对话 alone; 外部内核接入 is off by default.
    pluginsOn('light_ai');
    render(<Harness d={pi({ provider: 'anthropic', model: '' })}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    expect(isDisabled(row('mainModel')!)).toBe(false);
    const input = row('mainModel')!.querySelector('input')!;
    fireEvent.change(input, { target: { value: 'claude-sonnet-4-5' } });
    fireEvent.blur(input);
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ model: 'claude-sonnet-4-5' });
    cleanup();
    render(<Harness d={pi({ provider: '' })}><KernelGroup /></Harness>);
    openSteps();
    expect(row('mainModel')).toBeNull();
  });

  it("clears the runtime model on the way back to the default account, so Pi runs the connection's model", async () => {
    render(<Harness d={pi({ provider: 'anthropic', model: 'claude-sonnet-4-5' })}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    await click(screen.getByRole('button', { name: '服务提供方' }));
    await click(screen.getByRole('option', { name: '默认账号' }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ provider: '', model: '' });
  });

  it('keeps the saved runtime model when the default account is picked and the saved provider picked again', async () => {
    render(<Harness d={pi({ provider: 'anthropic', model: 'claude-sonnet-4-5' })}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    await click(screen.getByRole('button', { name: '服务提供方' }));
    await click(screen.getByRole('option', { name: '默认账号' }));
    await click(screen.getByRole('button', { name: '服务提供方' }));
    await click(screen.getByRole('option', { name: 'Anthropic API' }));
    expect(row('mainModel')!.querySelector('input')!.value).toBe('claude-sonnet-4-5');
    expect(screen.queryByRole('button', { name: '应用' })).toBeNull();
  });
});

describe("Pi's own section of 角色内核", () => {
  const flags = (catalog_priced: boolean) => ({ product_checkpoint: true, cost_limit_supported: true, catalog_priced, native_images: false, custom_tools: true });
  const tools = () => within(screen.getByRole('grid', { name: 'Pi 的工具' })).getAllByRole('row').slice(1).map((r) => [...r.querySelectorAll('td')].map((c) => c.textContent));

  it('locks the workspace and approval controls when tasks are off', () => {
    pluginsOn('light_ai');
    render(<Harness d={pi()}><KernelGroup /></Harness>);
    openSteps();
    for (const id of ['workspace', 'piApproval']) {
      const setting = row(id)!;
      expect(isDisabled(setting)).toBe(true);
      expect(setting.querySelector('[inert]')).not.toBeNull();
    }
  });

  it('lists the tools Pi found with their shell, and marks the ones that waited for a card in that session, not by the unapplied switch', async () => {
    render(<Harness d={pi()}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    const approval = () => tools().filter(([name]) => ['bash', 'edit', 'write'].includes(name!)).map((tool) => tool[3]);
    expect(approval()).toEqual(['需审批', '需审批', '需审批']);
    expect(tools().filter(([name]) => ['read', 'ls'].includes(name!)).map((tool) => tool[3])).toEqual(['越出工作区时需审批', '越出工作区时需审批']);
    await click(within(row('piApproval')!).getByRole('switch', { name: '写文件或运行命令前请求批准' }));
    expect(approval()).toEqual(['需审批', '需审批', '需审批']);
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ pi_tool_approval: false });
    cleanup();
    render(<Harness d={pi({ pi_session: { ...d.runtime.pi_session!, tool_approval: false } })}><KernelGroup /></Harness>);
    openSteps();
    expect(approval()).toEqual(['无', '无', '无']);
  });

  const costBox = () => within(row('maxCost')!).getByRole('spinbutton', { name: '单次运行费用上限' }) as HTMLInputElement;

  it('rounds a typed cost cap to $0.50 steps', async () => {
    render(<Harness d={pi({ capability_flags: flags(true) })}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    fireEvent.focus(costBox());
    fireEvent.change(costBox(), { target: { value: '2.37' } });
    fireEvent.blur(costBox());
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ max_budget_usd: 2.5 });
  });

  it('keeps the cost cap editable unless a saved, ready Pi runs a model without a catalog price', () => {
    const more = () => within(row('maxCost')!).getByRole('button', { name: '增加单次运行费用上限' });
    const box = () => within(row('maxCost')!).getByRole('spinbutton', { name: '单次运行费用上限' });
    render(<Harness d={pi({ capability_flags: flags(true) })}><KernelGroup /></Harness>);
    openSteps();
    expect(more().hasAttribute('aria-disabled')).toBe(false);
    cleanup();
    render(<Harness d={pi({ capability_flags: flags(false) })}><KernelGroup /></Harness>);
    openSteps();
    expect(more().getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(box().getAttribute('aria-describedby')!)?.textContent).toBe('当前模型无目录定价');
    cleanup();
    // Picked but not applied: the flag still describes the saved Codex.
    render(<Harness d={d} init={{ draft: { kernel: 'pi' } }}><KernelGroup /></Harness>);
    openSteps();
    expect(more().hasAttribute('aria-disabled')).toBe(false);
  });
});
