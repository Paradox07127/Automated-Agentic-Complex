import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge, type DesktopState } from '../../src/bridge';
import * as agentd from '../../src/bridge/agentd';
import { createQueryClient } from '../../src/data/queryClient';
import { narrator } from '../../src/guide/narrate';
import { FakeAudio, played } from './fakeAudio';

vi.mock('../../src/bridge/agentd', async (orig) => ({ ...(await orig<typeof import('../../src/bridge/agentd')>()), get: vi.fn(), previewVoice: vi.fn(), readCharacterVoice: vi.fn(), readBreezeVoice: vi.fn(), readVoiceBinding: vi.fn() }));

const clip = { ok: true, reason: null, first_audio_ms: 1, total_ms: 1, audio_ms: 1000, rtf: 0.2, sample_rate: 24000, pcm_base64: 'AAAA' };

function setUp({ state = 'ready', enabled = true, visible = true, language = 'zh' as string | null } = {}) {
  vi.mocked(agentd.get).mockResolvedValue({ plugins: { voice: enabled }, items: { voice: { state, reason: null } } });
  vi.spyOn(getBridge().app, 'runtime').mockResolvedValue({ visibility: { hidden: !visible } } as never);
  vi.mocked(agentd.readCharacterVoice).mockResolvedValue({ tuning: { loudness_db: null }, language } as never);
  vi.mocked(agentd.readBreezeVoice).mockResolvedValue({ tuning: {} } as never);
  vi.mocked(agentd.readVoiceBinding).mockResolvedValue(null as never);
  vi.mocked(agentd.previewVoice).mockResolvedValue(clip);
  const desktop = vi.spyOn(getBridge().desktop, 'onState').mockImplementation(() => () => {});
  const feed = vi.spyOn(getBridge().feed, 'subscribe').mockImplementation(() => () => {});
  return (event: string) => {
    if (event === 'mute' || event === 'unmute') feed.mock.calls[0]?.[0]({ event: 'presence', data: JSON.stringify({ voice: { muted: event === 'mute' } }), id: null });
    else desktop.mock.calls[0]?.[0]({ hidden: event === 'hide', plugins: event === 'off' ? [] : ['voice'], character: { id: 'a' } } as DesktopState);
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  played.length = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([['muted', { state: 'configured' }], ['off', { enabled: false }], ['hidden', { visible: false }], ['speaking another language', { language: 'en' }], ['of no known language', { language: null }]])(
  'she stays silent while %s',
  async (_, over) => {
    setUp(over);
    expect(await narrator(createQueryClient(), 'a', 1)).toBeNull();
  },
);

it('only sends the step still on screen to voice synthesis', async () => {
  const signal = setUp();
  const n = (await narrator(createQueryClient(), 'a', 1))!;
  n.say('跳过');
  n.say('一');
  await vi.waitFor(() => expect(played).toHaveLength(1));
  signal('mute');
  expect(played[0]!.source.stopped).toBe(true);
  signal('unmute');
  n.say('二');
  n.stop();
  await settle();
  n.say('关闭');
  n.close();
  await settle();
  expect(vi.mocked(agentd.previewVoice).mock.calls.map(([r]) => r.text)).toEqual(['一']);
  expect(played).toHaveLength(1);
});

it.each(['mute', 'hide', 'off'])('stays silent after %s, even if a clip arrives late', async (event) => {
  const signal = setUp();
  const n = (await narrator(createQueryClient(), 'a', 1))!;
  let finish!: () => void;
  vi.mocked(agentd.previewVoice).mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve(clip))));
  n.say(event);
  await vi.waitFor(() => expect(vi.mocked(agentd.previewVoice).mock.calls[0]?.[0].text).toBe(event));
  signal(event);
  finish();
  await settle();
  n.say('next ' + event);
  await settle();
  n.close();
  expect(played).toEqual([]);
  expect(vi.mocked(agentd.previewVoice).mock.calls.map(([r]) => r.text)).toEqual([event]);
});
