// AI 引擎's steps bar: where the applied setup stops (① who answers, ② account, ③ model), the stop's fix, the sections it opens, the
// tab mark's reason, and the compatible API's card staying usable while the backend is down.
import { useMemo, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_DIAG_BUDGET, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, useSettings, type RuntimeView } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { engineStop, stepRow } from '../../src/pages/settings/groups/KernelSteps';
import type { Vals } from '../../src/pages/settings/fields';
import type { Native } from '../../src/pages/settings/native';
import { groupOf } from '../../src/pages/settings/registry';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

let native: Native;
let models: WireModelSettings;

beforeEach(async () => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  models = (await window.agenticComplex.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

type Opts = { saved?: Vals; goRow?: (id: string) => void; agentdOff?: boolean };

function Harness({ runtime, o = {}, children }: { runtime: RuntimeView; o?: Opts; children: ReactNode }) {
  const diag = useMemo(() => diagView({ budget: WIRE_DIAG_BUDGET }), []);
  const n = { ...native, saved: { ...native.saved, ...o.saved } };
  // The page makes the whole group read-only while the backend is down.
  return (
    <SettingsHost native={n} runtime={runtime} models={models} diag={diag} goRow={o.goRow} agentdOff={o.agentdOff} ro={o.agentdOff}>
      {children}
    </SettingsHost>
  );
}

function Draft() {
  return <output data-testid="draft">{JSON.stringify(useSettings().model.draft)}</output>;
}

const pi = (over: Partial<WireRuntimePublic> = {}) => runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: 'anthropic', auth_source: 'api_key', ready: true, error: null, ...over } as WireRuntimePublic);
const keyed = (has_key: boolean) => ({ ...models, provider: 'anthropic' as const, backends: { ...models.backends, anthropic: { ...models.backends.anthropic, has_key } } });
const cells = () => within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getAllByRole('listitem');
const states = () => cells().slice(0, 3).map((c) => within(c).getByText(/^(已完成|待完成|等待前置步骤)$/).textContent);
const section = (name: string) => screen.getByRole('region', { name });
const opened = (name: string) => within(section(name)).getAllByRole('button')[0]!.getAttribute('aria-expanded');
const click = (el: Element) => act(async () => void fireEvent.click(el));

describe('AI 引擎 › steps bar', () => {
  it('stops Pi at ② while its provider has no key: the reason, 去填写 to the key row, ③ waiting and disabled, only 账号 open', async () => {
    models = keyed(false);
    const goRow = vi.fn();
    render(<Harness runtime={pi()} o={{ goRow }}><KernelGroup /></Harness>);
    expect(states()).toEqual(['已完成', '待完成', '等待前置步骤']);
    const [who, account, model] = cells();
    expect(who!.textContent).toContain('Pi');
    expect(account!.textContent).toContain('尚未填写 Anthropic API 的 API Key');
    expect(model!.textContent).toContain('连接账号后即可选择');
    expect(within(model!).getAllByRole('button')[0]!.getAttribute('aria-disabled')).toBe('true');
    expect([opened('谁来回答'), opened('账号'), opened('模型')]).toEqual(['false', 'true', 'false']);
    expect(document.querySelector('[data-row="apikey"]')).not.toBeNull();
    expect(document.querySelector('[data-row="chatModel"]')).toBeNull();
    await click(within(account!).getByRole('button', { name: '前往填写' }));
    expect(goRow).toHaveBeenCalledWith('apikey');
  });

  it('stops another kernel at ② on its sign-in node, with the chain\'s login command, 复制, 在终端运行 and 重新检测', async () => {
    const signedOut = runtimeView({ ...WIRE_RUNTIME, installed_runtimes: WIRE_RUNTIME.installed_runtimes.map((r) => ({ ...r, authenticated: false })), selected_runtime: null });
    const copy = vi.spyOn(window.agenticComplex!.clipboard, 'writeText');
    render(<Harness runtime={signedOut} o={{ saved: { 'plugins.harness_bridge': true } }}><KernelGroup /></Harness>);
    expect(states()).toEqual(['已完成', '待完成', '等待前置步骤']);
    const account = cells()[1]!;
    expect(account.textContent).toContain('未登录');
    expect(account.textContent).toContain('在终端执行 /opt/homebrew/bin/codex login');
    for (const name of ['复制', '在终端运行', '重新检测']) expect(within(account).getByRole('button', { name }), name).toBeTruthy();
    await click(within(account).getByRole('button', { name: '复制' }));
    expect(copy).toHaveBeenCalledWith('/opt/homebrew/bin/codex login');
  });

  it('stops at ① while 「AI 对话」 is off, and its 前往配置 leads to the switch in 功能', async () => {
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'light_ai'));
    const goRow = vi.fn();
    render(<Harness runtime={pi()} o={{ goRow, saved: { 'plugins.light_ai': false } }}><KernelGroup /></Harness>);
    expect(states()).toEqual(['待完成', '等待前置步骤', '等待前置步骤']);
    const who = cells()[0]!;
    expect(who.textContent).toContain('AI 对话未开启');
    await click(within(who).getByRole('button', { name: '前往配置' }));
    expect(goRow).toHaveBeenCalledWith('plugins.light_ai');
    expect(groupOf('plugins.light_ai')).toBe('perm');
  });

  it('marks all four cells done once ready, folds the three steps to their values, and a cell opens its step', async () => {
    models = keyed(true);
    const goRow = vi.fn();
    render(<Harness runtime={pi()} o={{ goRow }}><KernelGroup /></Harness>);
    expect(states()).toEqual(['已完成', '已完成', '已完成']);
    const [who, account, model, cost] = cells();
    expect(who!.textContent).toContain('Pi');
    expect(account!.textContent).toContain('Anthropic API │ 已保存 Key');
    expect(within(model!).getByRole('button', { name: '测试连接' })).toBeTruthy();
    expect(cost!.textContent).toMatch(/今日 \$0\.\d\d/);
    expect([opened('谁来回答'), opened('账号'), opened('模型')]).toEqual(['false', 'false', 'false']);
    expect(within(section('账号')).getAllByRole('button')[0]!.textContent).toContain('Anthropic API │ 已保存 Key');
    await click(within(model!).getAllByRole('button')[0]!);
    expect(opened('模型')).toBe('true');
    expect(goRow).toHaveBeenCalledWith('chatModel');
    await click(within(model!).getByRole('button', { name: '测试连接' }));
    expect(goRow).toHaveBeenLastCalledWith('mtest');
  });

  it('gives the tab mark the stopped cell\'s reason, on a row of AI 引擎', () => {
    const stop = engineStop({ ...native.saved, 'plugins.light_ai': false }, pi(), models);
    expect(stop?.reason).toBe('AI 对话未开启');
    expect(groupOf(stepRow(stop!.step, true))).toBe('kernel');
    const account = engineStop(native.saved, pi(), keyed(false));
    expect([account?.step, groupOf(stepRow(account!.step, true))]).toEqual(['account', 'kernel']);
    expect(engineStop(native.saved, pi(), keyed(true))).toBeNull();
  });
});

describe('AI 引擎 with the backend down', () => {
  it('keeps the compatible API\'s card usable in a section of its own while the agentd rows are read-only', async () => {
    models = { ...models, provider: 'compatible' };
    render(<Harness runtime={pi()} o={{ agentdOff: true }}><KernelGroup /><Draft /></Harness>);
    openSteps();
    expect(document.querySelector('[data-row="svc"]')?.getAttribute('aria-disabled')).toBe('true');
    const own = section('自建模型接口');
    expect(own.textContent).toContain('后台服务未运行');
    const card = await within(own).findByRole('region', { name: '自建模型接口（兼容 API）' });
    const url = within(card).getByRole('radio', { name: '地址' });
    expect(url.getAttribute('aria-disabled')).toBeNull();
    await click(url);
    expect(JSON.parse(screen.getByTestId('draft').textContent ?? '{}')).toHaveProperty('svc_llm');
  });
});
