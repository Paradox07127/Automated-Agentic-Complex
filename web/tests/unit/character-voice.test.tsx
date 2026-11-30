// 角色页「声线」: the rail item, its two tabs, a line synthesized with the draft tuning, a profile switch, 应用's PUT and the blocked pane.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireVoiceTuning } from '../../src/domain/wire';
import { MOTIONS } from '../../src/mock/character';
import type { MockRoute } from '../../src/mock/types';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';

const noop = () => {};

const props: OperatorProps = {
  roster: [
    { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] },
    { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: false, appearances: [] },
  ],
  current: 'si',
  sw: { state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop },
  offline: false,
  backoff: null,
  onRestart: noop,
  actions: MOTIONS,
  motionsError: null,
  onRetryMotions: noop,
  charState: null,
  toast: noop,
  pane: 'voice',
};

/** A Web Audio stand-in: a source plays until the test ends it. */
class FakeAudio {
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer = (_c: number, n: number, rate: number) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) });
  createBufferSource = () => ({ buffer: null, onended: null, connect: noop, start: noop, stop: noop });
  resume = async () => {};
  close = async () => {};
}

const sent = (method: string, path: string) =>
  vi.mocked(window.agenticComplex!.agentd.request).mock.calls.filter(([m, p]) => m === method && String(p).startsWith(path)).map(([, , body]) => body);

async function open(over: Partial<OperatorProps> = {}, routes: MockRoute[] = []) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  vi.spyOn(window.agenticComplex.agentd, 'request');
  render(
    <StrictMode>
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} {...over} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const line = (label: string) => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: new RegExp(label) });
const toCfg = async () => {
  await screen.findByRole('list', { name: '语音记录' });
  await act(async () => void fireEvent.click(tab('声线')));
  await screen.findByRole('radiogroup', { name: '档位' });
};

beforeEach(() => vi.stubGlobal('AudioContext', FakeAudio));
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('声线 on the rail', () => {
  it('sits between 动作 and 设定, and is the current item on the voice pane', async () => {
    await open();
    const rail = screen.getByRole('navigation', { name: '角色分区' });
    const cells = within(rail).getAllByRole('button');
    expect(cells.map((b) => b.textContent?.match(/总览|外观|动作|声线|设定/)?.[0])).toEqual(['总览', '外观', '动作', '声线', '设定']);
    expect(cells[3]?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-view="operator"]')?.getAttribute('data-panel')).toBe('wide');
  });
});

describe('声线 tabs', () => {
  it('opens on 语音记录 with the fixed lines, and 声线 has the settings rows', async () => {
    await open();
    await screen.findByRole('list', { name: '语音记录' });
    expect(tab('语音记录').getAttribute('aria-selected')).toBe('true');
    expect(line('早安').textContent).toContain('早上好。今天的日程我已经帮你理过一遍了。');
    expect(line('需要批准')).toBeTruthy();
    await toCfg();
    expect(tab('声线').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull();
    const seg = screen.getByRole('radiogroup', { name: '档位' });
    expect(within(seg).getAllByRole('radio').map((r) => r.textContent)).toEqual(['快速', '细腻']);
    expect(screen.getByRole('switch', { name: '尾音处理' }).getAttribute('aria-checked')).toBe('true');
    // 高级参数 opens on demand.
    expect(screen.queryByRole('slider', { name: '随机性' })).toBeNull();
    await act(async () => void fireEvent.click(tab('语音记录')));
    expect(screen.getByRole('list', { name: '语音记录' })).toBeTruthy();
  });
});

describe('试听', () => {
  it('synthesizes a clicked line with the draft tuning and plays it once, then from the cache', async () => {
    await open();
    await toCfg();
    await act(async () => void fireEvent.click(screen.getByRole('switch', { name: '尾音处理' })));
    await act(async () => void fireEvent.click(tab('语音记录')));
    // A draft: 已保存 / 改动后 picks the tuning to listen with.
    expect(within(screen.getByRole('radiogroup', { name: '试听使用' })).getByRole('radio', { name: '改动后' }).getAttribute('aria-checked')).toBe('true');
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(line('早安').getAttribute('aria-pressed')).toBe('true'));
    const asked = sent('POST', '/voice/preview') as Array<{ character: string; text: string; tuning: WireVoiceTuning }>;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ character: 'si', text: '早上好。今天的日程我已经帮你理过一遍了。', tuning: { postprocess: 'none', profile: null } });
    expect(screen.getByRole('status').textContent).toContain('首音 0.31 s');
    expect(screen.getByRole('status').textContent).toContain('RTF 0.21');
    expect(within(line('早安')).getByRole('img', { name: '已缓存' })).toBeTruthy();
    // Another line stops the first.
    await act(async () => void fireEvent.click(line('被点击')));
    await waitFor(() => expect(line('被点击').getAttribute('aria-pressed')).toBe('true'));
    expect(line('早安').getAttribute('aria-pressed')).toBe('false');
    // Back to 早安: played from the cache, no second request.
    await act(async () => void fireEvent.click(line('早安')));
    expect(line('早安').getAttribute('aria-pressed')).toBe('true');
    expect(sent('POST', '/voice/preview')).toHaveLength(2);
    // 已保存 listens with the saved tuning.
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '试听使用' })).getByRole('radio', { name: '已保存' })));
    await act(async () => void fireEvent.click(line('深夜')));
    await waitFor(() => expect(sent('POST', '/voice/preview')).toHaveLength(3));
    expect((sent('POST', '/voice/preview')[2] as { tuning: WireVoiceTuning }).tuning.postprocess).toBeNull();
  });

  it('reports a failed synthesis with the voice test wording', async () => {
    const toast = vi.fn();
    const fail: MockRoute = { method: 'POST', path: '/voice/preview', handler: () => ({ status: 200, body: { ok: false, reason: 'timeout', first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } }) };
    await open({ toast }, [fail]);
    await screen.findByRole('list', { name: '语音记录' });
    await act(async () => void fireEvent.click(line('早安')));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('试听未完成：请求超时', { severity: 'danger' }));
    expect(line('早安').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('声线 draft', () => {
  it('clears 采样步数 and 引导强度 on a profile switch, and 应用 PUTs the whole tuning', async () => {
    await open();
    await toCfg();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '高级参数' })));
    // The sliders show the profile's defaults.
    expect((screen.getByRole('slider', { name: '采样步数' }) as HTMLInputElement).value).toBe('4');
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '随机性' }), { target: { value: '1' } }));
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '采样步数' }), { target: { value: '10' } }));
    await act(async () => void fireEvent.change(screen.getByRole('slider', { name: '引导强度' }), { target: { value: '1.5' } }));
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('3');
    await act(async () => void fireEvent.click(screen.getByRole('radio', { name: '细腻' })));
    // The new profile's own steps and guidance.
    expect((screen.getByRole('slider', { name: '采样步数' }) as HTMLInputElement).value).toBe('32');
    expect((screen.getByRole('slider', { name: '引导强度' }) as HTMLInputElement).value).toBe('0.7');
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '应用' })));
    await waitFor(() => expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull());
    expect(sent('PUT', '/characters/si/voice')).toEqual([
      { tuning: { profile: 'dev', postprocess: null, reference_id: null, temperature: 1, top_k: null, sample_steps: null, cfg_rate: null } },
    ]);
  });

  it('恢复默认 sets every key to null, and 撤销 drops the draft', async () => {
    const saved: MockRoute = {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: () => ({
        status: 200,
        body: { tuning: { profile: 'dev', postprocess: 'none', reference_id: null, temperature: 0.9, top_k: null, sample_steps: null, cfg_rate: null }, language: 'ja', service: { profiles: [], reason: null } },
      }),
    };
    await open({}, [saved]);
    // A Japanese voice reads the Japanese lines.
    await screen.findByRole('list', { name: '语音记录' });
    expect(line('早安').textContent).toContain('おはよう');
    await toCfg();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '恢复默认' })));
    expect(screen.getByRole('group', { name: '声线改动' }).textContent).toContain('3');
    await act(async () => void fireEvent.click(within(screen.getByRole('group', { name: '声线改动' })).getByRole('button', { name: '撤销' })));
    expect(screen.queryByRole('group', { name: '声线改动' })).toBeNull();
  });
});

describe('声线 without a service', () => {
  it('blocks the pane with 前往配置 when the TTS does not answer', async () => {
    window.location.hash = '#/character?demo=voice-down';
    try {
      await open();
      await screen.findByRole('list', { name: '语音记录' });
      expect(screen.getByRole('button', { name: '前往配置' })).toBeTruthy();
      expect(document.body.textContent).toContain('无法连接');
    } finally {
      window.location.hash = '';
    }
  });

  it('says she has no voice, with no button', async () => {
    await open({ current: 'voice_a' });
    expect(await screen.findByText('当前角色没有声线')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '前往配置' })).toBeNull();
    expect(screen.queryByRole('list', { name: '语音记录' })).toBeNull();
  });
});
