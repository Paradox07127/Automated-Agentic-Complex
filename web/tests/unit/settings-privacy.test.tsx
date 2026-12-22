import { act, cleanup, configure, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import type { Native } from '../../src/pages/settings/native';
import { OutboundPlate } from '../../src/pages/settings/Outbound';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

configure({ asyncUtilTimeout: 3000 });

let native: Native;

/** Only these plug-ins run, and only they are saved on. */
function only(...ids: PluginId[]) {
  const on = Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), ids.includes(p.id)]));
  setPlugins(on);
  native = { ...native, saved: { ...native.saved, ...on } };
}

/** The readings and the role kernel the flow reads; a test turns on what it needs. */
const BASE = { kernel: 'codex', wintext: false, web: false, typing: false, shot: false, bgshot: false, agent_sessions: false, grain: 'focused', mask: true, voiceProvider: 'gsv_cpp' };

const set = (vals: Record<string, unknown>) => (native = { ...native, saved: { ...native.saved, ...vals } as Native['saved'] });

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  set(BASE);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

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

describe('隐私与数据 › 外部数据流向', () => {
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

  it('each node opens the row that controls it', async () => {
    only('screen_reading', 'screen_awareness');
    const { plate, goRow } = flow();
    for (const [name, row] of [[/^网页正文/, 'web'], [/^截图/, 'shot'], [/^模型服务/, 'kcur'], [/^发送前脱敏/, 'mask']] as const) {
      await act(async () => fireEvent.click(node(plate, name)));
      expect(goRow).toHaveBeenLastCalledWith(row);
    }
  });
});
