// Her lines in a tour, read in her voice: only when 语音 is ready and not muted, she shows and her voice speaks the display language.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import * as agentd from '../../src/bridge/agentd';
import { GuideRun } from '../../src/guide/GuideRun';
import { narrator, type Narrator } from '../../src/guide/narrate';
import type { GuideTour } from '../../src/guide/tours';
import i18n from '../../src/i18n';
import { FakeAudio, played } from './fakeAudio';

vi.mock('../../src/bridge/agentd', async (orig) => ({ ...(await orig<typeof import('../../src/bridge/agentd')>()), get: vi.fn(), previewVoice: vi.fn(), readCharacterVoice: vi.fn(), readBreezeVoice: vi.fn(), readVoiceBinding: vi.fn() }));

const TUNING = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
const BREEZE = { reference_id: null, emotion_strength: null, temperature: null, top_k: null, seed: null, instructions: {} };
function setUp({ voice = { state: 'ready', reason: null as string | null }, visible = true, language = 'zh' as string | null } = {}) {
  vi.mocked(agentd.get).mockResolvedValue({ items: { voice } });
  vi.spyOn(getBridge().avatar, 'state').mockResolvedValue({ visible } as Awaited<ReturnType<ReturnType<typeof getBridge>['avatar']['state']>>);
  vi.mocked(agentd.readCharacterVoice).mockResolvedValue({ tuning: TUNING, language } as Awaited<ReturnType<typeof agentd.readCharacterVoice>>);
  vi.mocked(agentd.readBreezeVoice).mockResolvedValue({ tuning: BREEZE } as Awaited<ReturnType<typeof agentd.readBreezeVoice>>);
  vi.mocked(agentd.readVoiceBinding).mockResolvedValue({ voiceId: 'v', language: language ?? 'zh' });
  vi.mocked(agentd.previewVoice).mockResolvedValue({ ok: true, reason: null, first_audio_ms: 1, total_ms: 1, audio_ms: 1000, rtf: 0.2, sample_rate: 24000, pcm_base64: 'AAAA' });
}

beforeEach(() => {
  played.length = 0;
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

  it('stays silent for a line asked after she is hidden or 语音 is muted mid-tour', async () => {
    setUp();
    const hidden = (await narrator('hide-a', 1))!;
    vi.spyOn(getBridge().avatar, 'state').mockResolvedValue({ visible: false } as Awaited<ReturnType<ReturnType<typeof getBridge>['avatar']['state']>>);
    hidden.say('藏起来之后');
    await new Promise((r) => setTimeout(r, 20));
    setUp();
    const muted = (await narrator('mute-a', 1))!;
    vi.mocked(agentd.get).mockResolvedValue({ items: { voice: { state: 'configured', reason: 'muted' } } });
    muted.say('静音之后');
    await new Promise((r) => setTimeout(r, 20));
    expect(agentd.previewVoice).not.toHaveBeenCalled();
    expect(played).toHaveLength(0);
  });

  it('reads only when her voice speaks the display language', async () => {
    setUp({ language: 'en' });
    expect(await narrator('a', 1)).toBeNull();
    await act(() => i18n.changeLanguage('en'));
    expect(await narrator('a', 1)).not.toBeNull();
    setUp({ language: 'zh' });
    expect(await narrator('a', 1)).toBeNull();
    setUp({ language: null });
    expect(await narrator('a', 1)).toBeNull();
  });

  it('asks the line again once her voice, its tuning or her Breeze settings changed', async () => {
    setUp();
    (await narrator('tune-a', 1))!.say('同一句');
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(1));
    vi.mocked(agentd.readCharacterVoice).mockResolvedValue({ tuning: { ...TUNING, temperature: 0.5 }, language: 'zh' } as Awaited<ReturnType<typeof agentd.readCharacterVoice>>);
    (await narrator('tune-a', 1))!.say('同一句');
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(2));
    vi.mocked(agentd.readBreezeVoice).mockResolvedValue({ tuning: { ...BREEZE, reference_id: 'calm' } } as Awaited<ReturnType<typeof agentd.readBreezeVoice>>);
    (await narrator('tune-a', 1))!.say('同一句');
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(3));
    vi.mocked(agentd.readVoiceBinding).mockResolvedValue({ voiceId: 'other', language: 'zh' });
    (await narrator('tune-a', 1))!.say('同一句');
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(4));
  });

  it('a line stopped before its audio came does not play', async () => {
    setUp();
    const n = (await narrator('stop-a', 1))!;
    n.say('一句');
    n.stop();
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(played).toHaveLength(0);
  });

  it('keeps the newest 32 lines read and asks again for an older one', async () => {
    setUp();
    const n = (await narrator('kept-a', 1))!;
    for (let i = 0; i <= 31; i++) n.say(`第${i}句`);
    n.say('第0句');
    // Each line asks whether she may speak before it reads, so the reads start a tick later.
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(32));
    n.say('第32句');
    n.say('第0句');
    await vi.waitFor(() => expect(agentd.previewVoice).toHaveBeenCalledTimes(34));
    await new Promise((r) => setTimeout(r, 20));
    expect(agentd.previewVoice).toHaveBeenCalledTimes(34);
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
});
