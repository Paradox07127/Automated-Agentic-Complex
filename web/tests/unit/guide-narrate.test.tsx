// Her lines in a tour, read in her voice: only when 语音 is ready and not muted, she shows and her voice speaks the display language.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import * as agentd from '../../src/bridge/agentd';
import { GuideRun } from '../../src/guide/GuideRun';
import { narrator, type Narrator } from '../../src/guide/narrate';
import type { GuideTour } from '../../src/guide/tours';
import i18n from '../../src/i18n';

vi.mock('../../src/bridge/agentd', async (orig) => ({ ...(await orig<typeof import('../../src/bridge/agentd')>()), get: vi.fn(), previewVoice: vi.fn(), readCharacterVoice: vi.fn() }));

const TUNING = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
const started: number[] = [];

class FakeAudio {
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer(_c: number, n: number) {
    return { getChannelData: () => new Float32Array(n), duration: 1 };
  }
  createBufferSource() {
    return { connect() {}, start: () => started.push(1), stop() {}, buffer: null };
  }
  createGain() {
    return { gain: { value: 1 }, connect() {} };
  }
  resume() {}
  close() {}
}

function setUp({ voice = { state: 'ready', reason: null as string | null }, visible = true, language = 'zh' as string | null } = {}) {
  vi.mocked(agentd.get).mockResolvedValue({ items: { voice } });
  vi.spyOn(getBridge().avatar, 'state').mockResolvedValue({ visible } as Awaited<ReturnType<ReturnType<typeof getBridge>['avatar']['state']>>);
  vi.mocked(agentd.readCharacterVoice).mockResolvedValue({ tuning: TUNING, language } as Awaited<ReturnType<typeof agentd.readCharacterVoice>>);
  vi.mocked(agentd.previewVoice).mockResolvedValue({ ok: true, reason: null, first_audio_ms: 1, total_ms: 1, audio_ms: 1000, rtf: 0.2, sample_rate: 24000, pcm_base64: 'AAAA' });
}

beforeEach(() => {
  started.length = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(agentd.previewVoice).mockReset();
  await act(() => i18n.changeLanguage('zh-Hans'));
});

describe('narrator', () => {
  it('stays silent when 语音 is muted, off or not ready', async () => {
    for (const voice of [{ state: 'configured', reason: 'muted' }, { state: 'unavailable', reason: 'plugin_off' }, { state: 'unavailable', reason: 'base_absent' }]) {
      setUp({ voice });
      expect(await narrator('a', 1)).toBeNull();
    }
  });

  it('stays silent while she is hidden', async () => {
    setUp({ visible: false });
    expect(await narrator('a', 1)).toBeNull();
  });

  it('stays silent when her voice speaks another language than the display', async () => {
    setUp({ language: 'zh' });
    await act(() => i18n.changeLanguage('en'));
    expect(await narrator('a', 1)).toBeNull();
    await act(() => i18n.changeLanguage('ja'));
    expect(await narrator('a', 1)).toBeNull();
  });

  it('reads a line in her voice, and the same line again from the cache', async () => {
    setUp();
    const n = (await narrator('cache-a', 1))!;
    n.say('第一句');
    await vi.waitFor(() => expect(started).toHaveLength(1));
    n.say('第一句');
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(agentd.previewVoice).toHaveBeenCalledTimes(1);
    expect(agentd.previewVoice).toHaveBeenCalledWith({ character: 'cache-a', text: '第一句', tuning: TUNING });
  });

  it('asks a failed line again', async () => {
    setUp();
    vi.mocked(agentd.previewVoice).mockResolvedValueOnce({ ok: false, reason: 'unreachable', first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null });
    const n = (await narrator('retry-a', 1))!;
    n.say('一句');
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(1));
    await act(async () => {});
    n.say('一句');
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(agentd.previewVoice).toHaveBeenCalledTimes(2);
  });

  it('a line stopped before its audio came does not play', async () => {
    setUp();
    const n = (await narrator('stop-a', 1))!;
    n.say('一句');
    n.stop();
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(started).toHaveLength(0);
  });
});

describe('GuideRun', () => {
  const tour: GuideTour = { id: 'n', page: 'chat', kind: 'weak', steps: [{ speaker: 'her', text: '按住 {key:hk_ptt} 说话' }, { speaker: 'her', text: '第二句' }] };

  it('reads her line once her box shows, with the key filled in, and stops it when the step changes or the tour ends', () => {
    const voice: Narrator = { say: vi.fn(), stop: vi.fn(), close: vi.fn() };
    const { unmount } = render(<GuideRun tour={tour} saved={{ hk_ptt: '⌃⌥V' }} her={{ name: '甲' }} voice={voice} onEnd={() => {}} />);
    expect(voice.say).toHaveBeenLastCalledWith('按住 ⌃⌥V 说话');
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    expect(voice.stop).toHaveBeenCalledTimes(1);
    expect(voice.say).toHaveBeenLastCalledWith('第二句');
    unmount();
    expect(voice.stop).toHaveBeenCalledTimes(2);
  });

  it('does not read a tip card', () => {
    const voice: Narrator = { say: vi.fn(), stop: vi.fn(), close: vi.fn() };
    render(<GuideRun tour={{ ...tour, steps: [{ speaker: 'tip', text: '提示' }] }} saved={{}} her={{ name: '甲' }} voice={voice} onEnd={() => {}} />);
    expect(voice.say).not.toHaveBeenCalled();
  });
});
