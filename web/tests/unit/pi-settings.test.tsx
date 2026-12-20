// Pi rows of 角色内核 and pi 账号与凭据: xAI, the test result, the catalog button, the keyless compatible API, Pi's account rows and its readiness codes.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { failure } from '../../src/pages/settings/api';
import { runtimeView } from '../../src/pages/settings/ctx';
import { RUNTIME_ERROR } from '../../src/domain/runtimeError';
import { modelTestText, SVC } from '../../src/pages/settings/fields';
import { LiveScreen } from '../../src/pages/settings/groups/LiveScreen';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import type { ModelInit } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings } from '../../src/pages/settings/wire';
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
    const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockImplementation(async (name) => { if (name === 'collaborate') on = true; });
    request.mockImplementation(async (_, path) => {
      if (path === '/live/key') return { status: 200, body: { has_key: true } };
      if (path === '/live/test') return { status: 200, body: { ok: true } };
      if (path === '/live/stop') on = false;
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
});

describe('Grok / xAI in pi 账号与凭据', () => {
  it('is a model service with its own key slot and no address row, like DeepSeek', async () => {
    expect(SVC.find((o) => o.value === 'xai')?.label).toBe('Grok / xAI');
    render(<Harness d={{ ...d, models: { ...d.models, provider: 'xai' } }}><PiSections /></Harness>);
    expect(row('apiBase')).toBeNull();
    fireEvent.change(row('apikey')!.querySelector('input[aria-label="API Key"]')!, { target: { value: 'xai-0123456789' } });
    await click(within(row('apikey')!).getByRole('button', { name: '保存' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'xai', api_key: 'xai-0123456789' });
  });
});

describe('测试连接 result', () => {
  it('names kernel, service, model, time, tokens and cost of a Pi test', () => {
    const r = { ok: true, kernel: 'pi', provider: 'anthropic', model: 'claude-haiku-5-5', elapsed_ms: 812, tokens: { input_tokens: 1000, output_tokens: 12, cache_read_input_tokens: 150, cache_creation_input_tokens: 30 }, cost_usd: 0.0012 };
    expect(modelTestText(r)).toBe('Pi │ Anthropic API │ claude-haiku-5-5 │ 812 ms │ 1192 tokens │ $0.0012');
    expect(modelTestText({ ...r, provider: 'xai', cost_usd: 0 })).toBe('Pi │ Grok / xAI │ claude-haiku-5-5 │ 812 ms │ 1192 tokens │ $0.0000');
  });

  it('leaves out the null fields of another kernel', async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通 │ Codex │ claude-haiku-5-5 │ 812 ms');
    expect(row('mtest')?.textContent).not.toMatch(/tokens|\$/);
  });

  it('clears the result once another saved service is in use', async () => {
    const ui = render(<Harness d={d}><PiSections /></Harness>);
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('已连通');
    ui.rerender(<Harness d={{ ...d, models: { ...d.models, provider: 'xai' } }}><PiSections /></Harness>);
    await settle();
    expect(row('mtest')?.textContent).not.toContain('已连通');
  });

  it('shows a failed test by the code text, not the generic sentence', async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    await settle();
    request.mockRejectedValueOnce(new AgentdCallError(400, 'auth_expired', undefined, {}, 'x'));
    await click(screen.getByRole('button', { name: '测试' }));
    expect(row('mtest')?.textContent).toContain('未能连通：登录已过期，请前往「设置 › AI 引擎」重新登录');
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
});

describe("Pi's model catalog", () => {
  const withModel = (model: string): Loaded => ({ ...d, models: { ...d.models, backends: { ...d.models.backends, anthropic: { ...d.models.backends.anthropic, model } } } });

  it("lists a Pi service's models from the catalog without a click, with the picked model's capabilities", async () => {
    render(<Harness d={d}><PiSections /></Harness>);
    await settle();
    expect(sent('POST', '/model/catalog')).toEqual({});
    expect(await options('默认模型')).toEqual(['Claude Haiku 5.5', 'Claude Sonnet 5', 'Claude Instant 2']);
    expect(row('chatModel')?.textContent).toContain('上下文 200k │ 最大输出 64k │ 图像输入 │ 思考 │ 有目录价格');
  });

  it("shows 思考强度 for a thinking model only, with that model's levels, and saves the pick", async () => {
    render(<Harness d={d}><PiSections /><ApplyBar /></Harness>);
    await settle();
    expect(await options('思考强度')).toEqual(['模型默认', '关闭', '最低', '低', '中', '高']);
    await click(screen.getByRole('option', { name: '高' }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'anthropic', reasoning_effort: 'high' });
    cleanup();
    render(<Harness d={withModel('claude-sonnet-5')}><PiSections /></Harness>);
    await settle();
    expect(await options('思考强度')).toEqual(['模型默认', '关闭', '最低', '低', '中', '高', '很高', '最高']);
    cleanup();
    render(<Harness d={withModel('claude-instant-2')}><PiSections /></Harness>);
    await settle();
    expect(row('think')).toBeNull();
    expect(row('chatModel')?.textContent).toContain('上下文 100k │ 最大输出 4k │ 不计价');
  });

  it('leaves a compatible API and ChatGPT to their own list, fetched on a click', async () => {
    render(<Harness d={{ ...d, models: compatible('http://127.0.0.1:11434/v1') }}><PiSections /></Harness>);
    await settle();
    expect(sent('POST', '/model/catalog')).toBeUndefined();
    expect(row('think')).toBeNull();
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

  it('writes 上下文长度 and 最大输出 in k', () => {
    render(<Harness d={caps({})}><PiSections /></Harness>);
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect((row('ctxWindow')!.querySelector('input') as HTMLInputElement).value).toBe('128k');
    expect((row('maxOut')!.querySelector('input') as HTMLInputElement).value).toBe('4k');
  });

  it("offers Pi's levels for a thinking model without a level map once 思考 is on", async () => {
    render(<Harness d={caps({ reasoning: false })}><PiSections /></Harness>);
    expect(row('think')).toBeNull();
    cleanup();
    render(<Harness d={caps({ reasoning: true })}><PiSections /></Harness>);
    expect(await options('思考强度')).toEqual(['模型默认', '关闭', '最低', '低', '中', '高']);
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

  it('waits for the service choice before writing a capability', () => {
    render(<Harness d={caps({})} init={{ draft: { svc: 'compatible' } }}><PiSections /></Harness>);
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('switch', { name: '图像输入' }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('其他（Pi 目录）', () => {
  const other = (pi_provider: string, has_key = false): Loaded => ({
    ...d,
    models: { ...d.models, provider: 'pi_catalog', backends: { ...d.models.backends, pi_catalog: { ...d.models.backends.pi_catalog, pi_provider, has_key } } },
  });

  it("is a model service whose provider comes from Pi's catalog, less the services with their own entry", async () => {
    expect(SVC.find((o) => o.value === 'pi_catalog')?.label).toBe('其他（Pi 目录）');
    render(<Harness d={other('')}><PiSections /><ApplyBar /></Harness>);
    await settle();
    expect(row('apiBase')).toBeNull();
    // The catalog's providers join the provider cards by name, folded, in place of the bare 其他（Pi 目录）; picking one is a draft of that section.
    expect(within(screen.getByRole('radiogroup', { name: '模型提供方' })).queryByRole('radio', { name: /其他（Pi 目录）/ })).toBeNull();
    await click(screen.getByRole('button', { name: /Pi 目录中的其他提供方/ }));
    expect(within(screen.getByRole('radiogroup', { name: 'Pi 目录中的其他提供方' })).getAllByRole('radio').map((r) => r.querySelector('span')!.textContent)).toEqual(['Groq（Pi 目录）', 'OpenRouter（Pi 目录）']);
    await click(screen.getByRole('radio', { name: /^Groq（Pi 目录）/ }));
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('POST', '/model/settings')).toEqual({ provider: 'pi_catalog', pi_provider: 'groq' });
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
});

describe('Pi readiness codes', () => {
  it('has a sentence for each Pi code', () => {
    for (const code of ['select_model', 'credentials_missing', 'pi_model_unavailable', 'pi_runtime_unavailable', 'sdk_startup_timeout', 'pi_runner_error', 'pi_node_version_mismatch'])
      expect(RUNTIME_ERROR[code]?.label, code).toBeTruthy();
  });

  it('links select_model to the chat-model row', async () => {
    const goRow = vi.fn();
    render(<Harness d={pi({ ready: false, error: 'select_model' })} goRow={goRow}><KernelGroup /></Harness>);
    openSteps();
    expect(screen.getByText('未就绪：尚未选择模型')).toBeTruthy();
    await click(within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getByRole('button', { name: '选择模型' }));
    expect(goRow).toHaveBeenCalledWith('chatModel');
  });

  it('failure() falls back to the code text before the generic sentence', () => {
    expect(failure(new AgentdCallError(400, 'rate_limited', undefined, {}, 'x')).text).toBe('请求过于频繁，请稍后重试');
    expect(failure(new AgentdCallError(400, 'some_new_code', undefined, {}, 'x')).text).toBe('后台服务未接受此项修改');
  });
});

describe('a failed call with a kernel readiness code', () => {
  it('reads the kernel reason, not the generic text', () => {
    expect(failure(new AgentdCallError(502, 'pi_runner_error', undefined, { error: 'pi_runner_error' }, 'pi_runner_error')).text)
      .toBe('Pi 运行异常，请重新检测');
  });
});

describe("Pi's own section of 角色内核", () => {
  const flags = (catalog_priced: boolean) => ({ product_checkpoint: true, cost_limit_supported: true, catalog_priced, native_images: false, custom_tools: true });
  const tools = () => within(screen.getByRole('grid', { name: 'Pi 的工具' })).getAllByRole('row').slice(1).map((r) => [...r.querySelectorAll('td')].map((c) => c.textContent));

  it('lists the tools Pi found with their shell, and the approval switch marks the ones that wait for a card', async () => {
    render(<Harness d={pi()}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    expect(tools()).toEqual([
      ['read', '可用', '无', '无'],
      ['bash', '可用', '/bin/bash', '需审批'],
      ['edit', '可用', '无', '需审批'],
      ['write', '可用', '无', '需审批'],
      ['ls', '可用', '无', '无'],
      ['grep', '本机未安装 rg', '无', '无'],
      ['find', '本机未安装 fd', '无', '无'],
    ]);
    await click(within(row('piApproval')!).getByRole('switch', { name: '写文件或运行命令前请求批准' }));
    expect(tools().map((t) => t[3])).toEqual(['无', '无', '无', '无', '无', '无', '无']);
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ pi_tool_approval: false });
  });

  it('locks 工作区 and the approval switch while 派发任务与定时任务 is off', () => {
    pluginsOn('light_ai');
    render(<Harness d={pi()}><KernelGroup /></Harness>);
    openSteps();
    for (const id of ['workspace', 'piApproval']) {
      const r = row(id)!;
      expect(r.closest('[aria-disabled="true"]') ?? r.querySelector('[aria-disabled="true"]')).not.toBeNull();
      expect(r.textContent).toContain('开启「派发任务与定时任务」后可用');
    }
  });

  it("reads 未启动 before a Pi session started, and the kernel table, not the card, shows the SDK version once one did", async () => {
    const piRow = () => within(screen.getByRole('grid', { name: '内核' })).getByRole('row', { name: /Pi/ });
    render(<Harness d={pi({ pi_session: null })}><KernelGroup /></Harness>);
    openSteps();
    expect(row('piTools')?.textContent).toContain('未启动');
    await click(screen.getByRole('button', { name: '更换内核' }));
    expect(piRow().textContent).not.toContain('1.4.0');
    cleanup();
    render(<Harness d={pi()}><KernelGroup /></Harness>);
    openSteps();
    await click(screen.getByRole('button', { name: '更换内核' }));
    expect(piRow().textContent).toContain('1.4.0');
    expect(row('kcur')?.textContent).not.toContain('1.4.0');
  });

  const costBox = () => within(row('maxCost')!).getByRole('spinbutton', { name: '单次运行费用上限' }) as HTMLInputElement;

  it('writes the cost cap as $2.50', () => {
    render(<Harness d={pi({ max_budget_usd: 2.5 })}><KernelGroup /></Harness>);
    openSteps();
    expect(costBox().value).toBe('$2.50');
  });

  it('rounds a typed cost cap to $0.50 steps', async () => {
    render(<Harness d={pi({ capability_flags: flags(true) })}><KernelGroup /><ApplyBar /></Harness>);
    openSteps();
    fireEvent.focus(costBox());
    fireEvent.change(costBox(), { target: { value: '2.37' } });
    fireEvent.blur(costBox());
    await click(screen.getByRole('button', { name: '应用' }));
    expect(sent('PUT', '/character/runtime')).toEqual({ max_budget_usd: 2.5 });
  });

  it('shows the lowest cost cap, locked, before agentd answered', () => {
    render(<Harness d={pi({ max_budget_usd: undefined })}><KernelGroup /></Harness>);
    openSteps();
    expect(costBox().value).toBe('$0.50');
    expect(costBox().disabled).toBe(true);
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
