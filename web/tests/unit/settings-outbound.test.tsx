import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import type { WireRuntimePublic } from '../../src/domain/wire';
import i18n from '../../src/i18n';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative, routes } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, type RuntimeView } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import type { ModelInit } from '../../src/pages/settings/model';
import { OutboundPlate } from '../../src/pages/settings/Outbound';
import type { PermRow } from '../../src/pages/settings/perms';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

async function mockGet<T>(path: string): Promise<T> {
  const r = routes.find((x) => x.method === 'GET' && x.path === path);
  const res = await r!.handler({ method: 'GET', path, params: {}, query: new URLSearchParams(), body: null });
  return res.body as T;
}
const runtimeWire = () => mockGet<WireRuntimePublic>('/character/runtime');

let native: Native;
let wire: WireRuntimePublic;

function Harness({ children, init = {}, runtime = null, agentdOff = false, noRuntime = false }: { children: ReactNode; init?: ModelInit; runtime?: RuntimeView | null; agentdOff?: boolean; noRuntime?: boolean }) {
  return (
    <SettingsHost native={native} runtime={noRuntime ? null : (runtime ?? runtimeView(wire))} init={init} agentdOff={agentdOff} scopes={null} recheckPerms={async () => 'denied'}>
      {children}
    </SettingsHost>
  );
}

beforeEach(async () => {
  // A restart a test left waiting stays in localStorage.
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  wire = await runtimeWire();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe(' 观察: 外部数据流向', () => {
  const plate = () => screen.getByRole('region', { name: '外发总览' });
  // Each reading sent out now names its service in its button; the names of those readings.
  const out = () => within(plate()).queryAllByRole('button', { name: /：送到.+，前往设置$/ }).map((b) => b.getAttribute('aria-label')!.split('：')[0]!);
  const service = () => within(plate()).getByRole('button', { name: /^模型服务：/ }).getAttribute('aria-label');
  // Computer use and Read My Screen send the window text they read whatever Screen Awareness's switches say.
  const noComputerUse = () => PLUGINS.map((p) => p.id).filter((id) => id !== 'computer_use');
  const noWindowReaders = () => noComputerUse().filter((id) => id !== 'screen_reading');

  it('leaves a reading out when its switch or the plug-in owning it is off', () => {
    pluginsOn(...noWindowReaders());
    const actions = i18n.t('settings:feature.outbound.actions');
    render(
      <Harness init={{ draft: { wintext: false, typing: true, actions: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(false);
    expect(out()).toContain('输入中的文字');
    expect(out()).toContain(actions);
    cleanup();
    render(
      <Harness init={{ draft: { actions: false } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).not.toContain(actions);
    cleanup();
    pluginsOn(...noComputerUse().filter((id) => id !== 'screen_awareness'));
    render(
      <Harness init={{ draft: { wintext: true, shot: true, actions: true } }}>
        <SeeGroup />
      </Harness>,
    );
    // Read My Screen still sends the window it reads.
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(true);
    expect(out()).toContain('截图');
    expect(out()).not.toContain(actions);
    cleanup();
    pluginsOn(...noWindowReaders().filter((id) => id !== 'screen_awareness'));
    render(
      <Harness init={{ draft: { wintext: true, shot: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(false);
  });

  it('sends window text while computer use runs, with Screen Awareness and its switch off', () => {
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'screen_awareness'));
    render(
      <Harness init={{ draft: { wintext: false, shot: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(true);
    expect(out()).toContain('截图');
  });

  it('lists the activity summary while Screen Awareness runs, whatever its finer switches say, and the node opens that switch', async () => {
    const goRow = vi.fn();
    const activity = i18n.t('settings:feature.outbound.activity');
    render(
      <SettingsHost native={native} runtime={runtimeView(wire)} init={{ draft: { wintext: false, web: false, typing: false, actions: false } }} goRow={goRow}>
        <SeeGroup />
      </SettingsHost>,
    );
    expect(out()).toContain(activity);
    await act(async () => fireEvent.click(within(plate()).getByRole('button', { name: new RegExp(`^${activity}：`) })));
    expect(goRow).toHaveBeenCalledWith('plugins.screen_awareness');
    cleanup();
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'screen_awareness' && id !== 'external_access'));
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).not.toContain(activity);
  });

  it('sends agent sessions only while their plug-in runs, and the node opens that switch', async () => {
    const goRow = vi.fn();
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'coding_sessions'));
    render(
      <SettingsHost native={native} runtime={runtimeView(wire)} init={{ draft: { agent_sessions: true } }}>
        <SeeGroup />
      </SettingsHost>,
    );
    expect(out()).not.toContain('智能体会话记录');
    cleanup();
    pluginsOn();
    render(
      <SettingsHost native={native} runtime={runtimeView(wire)} init={{ draft: { agent_sessions: true } }} goRow={goRow}>
        <SeeGroup />
      </SettingsHost>,
    );
    expect(out()).toContain('智能体会话记录');
    await act(async () => fireEvent.click(within(plate()).getByRole('button', { name: /^智能体会话记录：/ })));
    expect(goRow).toHaveBeenCalledWith('plugins.coding_sessions');
  });

  it('leaves window text out at the status level, where agentd sends no window text', () => {
    pluginsOn(...noWindowReaders());
    render(
      <Harness init={{ draft: { wintext: true, observe: true, grain: 'status' } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(false);
  });

  it('sends both screenshot readings where the system has no screen recording permission, and keeps an unread one unknown', () => {
    const shots = (state: PermRow['state']) => {
      render(
        <SettingsHost native={native} runtime={runtimeView(wire)} init={{ draft: { shot: true, bgshot: true } }} perms={PERMISSIONS.map((p) => (p.kind === 'screenRecording' ? { ...p, state } : p))}>
          <SeeGroup />
        </SettingsHost>,
      );
      const nodes = within(plate()).getAllByRole('button', { name: /^(截图|后台截图)/ });
      const said = nodes.map((b) => (/：送到/.test(b.getAttribute('aria-label')!) ? 'sent' : b.textContent!.includes('未读取') ? 'unread' : 'off'));
      cleanup();
      return said;
    };
    expect(shots('unsupported')).toEqual(['sent', 'sent']);
    expect(shots('denied')).toEqual(['off', 'off']);
    expect(shots('loading')).toEqual(['unread', 'unread']);
    expect(shots('unread')).toEqual(['unread', 'unread']);
  });

  it('says Pi on a local service without a key keeps the model service on this computer', () => {
    render(
      <Harness noRuntime init={{ vals: { kernel: 'pi', acct: 'local_no_auth' }, draft: { wintext: true, observe: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(service()).toMatch(/^模型服务：Pi │ .+ │ 本机，不外发，前往设置$/);
  });

  it('names the kernel the backend runs, not one picked and not yet applied', () => {
    render(
      <Harness init={{ draft: { kernel: 'pi', acct: 'local_no_auth' } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(service()).not.toMatch(/本机，不外发/);
  });

  it('lists the shared views of live collaboration, sent to the collaboration model', () => {
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).toContain('共享画面和确认发送的文字');
    expect(within(plate()).getByRole('button', { name: /^共享画面和确认发送的文字：送到协作模型，前往设置$/ })).toBeTruthy();
    cleanup();
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'screen_live'));
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).not.toContain('共享画面和确认发送的文字');
  });

  it('says built-in Breeze speech stays on this computer, as built-in GPT-SoVITS does', () => {
    const tts = () => within(plate()).getByRole('button', { name: /^语音合成服务：/ }).getAttribute('aria-label');
    for (const provider of ['local-breeze', 'local-gsv'] as const) {
      render(
        <SettingsHost native={native} runtime={runtimeView(wire)} diag={{ ...diagView(null), voiceSource: { provider, reason: null } }}>
          <SeeGroup />
        </SettingsHost>,
      );
      expect(tts()).toBe('语音合成服务：本机，不外发，前往设置');
      cleanup();
    }
    render(
      <SettingsHost native={{ ...native, saved: { ...native.saved, voiceProvider: 'breeze_cpp' } }} runtime={runtimeView(wire)}>
        <SeeGroup />
      </SettingsHost>,
    );
    expect(tts()).toBe('语音合成服务：本机，不外发，前往设置');
  });
});

describe('隐私与数据 › 外部数据流向', () => {
  /** Only these plug-ins run, and only they are saved on. */
  function only(...ids: PluginId[]) {
    const on = Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), ids.includes(p.id)]));
    setPlugins(on);
    native = { ...native, saved: { ...native.saved, ...on } };
  }

  /** The readings and the role kernel the flow reads; a test turns on what it needs. */
  const BASE = { kernel: 'codex', wintext: false, web: false, typing: false, shot: false, bgshot: false, agent_sessions: false, grain: 'focused', mask: true, voiceProvider: 'gsv_cpp' };

  const set = (vals: Record<string, unknown>) => (native = { ...native, saved: { ...native.saved, ...vals } as Native['saved'] });

  beforeEach(() => set(BASE));

  function flow(goRow = vi.fn()) {
    render(
      <SettingsHost native={native} perms={PERMISSIONS} goRow={goRow}>
        <OutboundPlate />
      </SettingsHost>,
    );
    return { plate: screen.getByRole('region', { name: '外发总览' }), goRow };
  }

  const node = (plate: HTMLElement, name: RegExp) => within(plate).getByRole('button', { name });
  const sent = (plate: HTMLElement) => within(plate).queryAllByRole('button', { name: /：送到.+，前往设置$/ }).map((b) => b.getAttribute('aria-label'));

  it('with every plug-in off, greys every source as 未开启 and sends nothing, whatever its own switch says', () => {
    only();
    set({ wintext: true, web: true, typing: true, shot: true, bgshot: true, agent_sessions: true });
    const { plate } = flow();
    for (const s of ['对话内容（语音与文字）', '窗口标题和文字', '网页正文', '输入中的文字', '截图', '智能体会话记录', '语音（送去合成的文字）']) {
      expect(node(plate, new RegExp(`^${s.replace(/[()（）]/g, '.')}.*：未开启，前往设置$`)).dataset.on).toBe('false');
    }
    expect(sent(plate)).toEqual([]);
    // Off features have no service column entry.
    expect(within(plate).queryByRole('button', { name: /^动作生成服务/ })).toBeNull();
    expect(within(plate).queryByRole('button', { name: /^动捕服务/ })).toBeNull();
  });

  it('with screenshots and page text on, sends both to the model service through redaction and the lists', () => {
    only('screen_reading', 'screen_awareness');
    set({ shot: true, web: true });
    const { plate } = flow();
    expect(sent(plate).sort()).toEqual(['截图：送到模型服务，前往设置', '活动类别、今日使用时长和常用应用名：送到模型服务，前往设置', '窗口标题和文字：送到模型服务，前往设置', '网页正文：送到模型服务，前往设置']);
    expect(node(plate, /^发送前脱敏/).getAttribute('aria-label')).toBe('发送前脱敏敏感信息：开启，前往设置');
  });

  it('屏幕识读 sends the window text it reads whatever the window text switch says, and screenshots with 附带截图', () => {
    only('screen_reading');
    expect(sent(flow().plate)).toEqual(['窗口标题和文字：送到模型服务，前往设置']);
    cleanup();
    set({ shot: true });
    expect(sent(flow().plate)).toEqual(['窗口标题和文字：送到模型服务，前往设置', '截图：送到模型服务，前往设置']);
  });

  it('with 附带截图 on, 电脑操作 alone sends screenshots and the window text it reads, and 屏幕感知 alone sends screenshots only with 后台截图 on', () => {
    only('computer_use');
    set({ shot: true });
    expect(sent(flow().plate)).toEqual(['窗口标题和文字：送到模型服务，前往设置', '截图：送到模型服务，前往设置']);
    cleanup();
    only('screen_awareness');
    // Its activity summary goes with every turn whatever the screenshot switches say.
    const activity = '活动类别、今日使用时长和常用应用名：送到模型服务，前往设置';
    expect(sent(flow().plate)).toEqual([activity]);
    cleanup();
    set({ shot: false, bgshot: true });
    expect(sent(flow().plate)).toEqual([activity, '后台截图：送到模型服务，前往设置']);
  });

  it('names an outside voice provider as the speech service, and the built-in engine as staying on this computer', () => {
    only('voice');
    set({ voiceProvider: 'openai_speech' });
    let { plate } = flow();
    expect(sent(plate)).toEqual(['语音（送去合成的文字）：送到语音合成服务，前往设置']);
    expect(node(plate, /^语音合成服务/).textContent).toContain('OpenAI 兼容接口');
    cleanup();
    set({ voiceProvider: 'gsv_cpp' });
    ({ plate } = flow());
    expect(node(plate, /^语音合成服务/).textContent).toContain('本机，不外发');
  });

  it('lists the motion services only while their features are on', () => {
    only('motion_generation', 'motion_capture');
    const { plate } = flow();
    expect(node(plate, /^动作生成服务/)).toBeTruthy();
    expect(node(plate, /^动捕服务/)).toBeTruthy();
  });

  it('says memory sorting sends your profile with recent chats, and names the memory node as what outside programs get', () => {
    only('light_ai', 'external_access');
    const { plate } = flow();
    expect(node(plate, /^对话内容/).textContent).toContain('档案');
    expect(node(plate, /^给外部程序的记忆/).getAttribute('data-on')).toBe('true');
  });

  it('says window text cannot be read without the Accessibility permission', () => {
    only('screen_reading');
    const perms = PERMISSIONS.map((p) => (p.kind === 'accessibility' ? { ...p, state: 'denied' as const } : p));
    render(
      <SettingsHost native={native} perms={perms}>
        <OutboundPlate />
      </SettingsHost>,
    );
    expect(node(screen.getByRole('region', { name: '外发总览' }), /^窗口标题和文字/).textContent).toContain('没有辅助功能权限');
  });

  it('each node opens the row that controls it', async () => {
    only('screen_reading', 'screen_awareness');
    const { plate, goRow } = flow();
    for (const [name, row] of [[/^网页正文/, 'web'], [/^截图/, 'shot'], [/^模型服务/, 'kcur'], [/^发送前脱敏/, 'mask']] as const) {
      await act(async () => fireEvent.click(node(plate, name)));
      expect(goRow).toHaveBeenLastCalledWith(row);
    }
  });
});

describe(' bottom apply bar', () => {
  it('applies every draft in one agentd write', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness init={{ draft: { maxCost: 2, kernel: 'pi' } }}>
        <ApplyBar />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', expect.objectContaining({ max_budget_usd: 2, backend: 'pi' }), undefined);
    expect(screen.getByTestId('toast').textContent).toBe('已应用 2 项');
  });

  it('cannot apply while the backend is off, even from a group that stays writable', () => {
    render(
      <Harness init={{ draft: { maxCost: 2 } }} agentdOff>
        <ApplyBar />
      </Harness>,
    );
    expect(screen.getByRole('button', { name: '应用' }).getAttribute('aria-disabled')).toBe('true');
  });
});
