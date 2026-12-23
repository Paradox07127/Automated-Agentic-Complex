// Her lines in a tour, read in her voice.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import * as agentd from '../../src/bridge/agentd';
import { createQueryClient } from '../../src/data/queryClient';
import { narrator } from '../../src/guide/narrate';
import { FakeAudio, played } from './fakeAudio';

vi.mock('../../src/bridge/agentd', async (orig) => ({ ...(await orig<typeof import('../../src/bridge/agentd')>()), get: vi.fn(), previewVoice: vi.fn(), readCharacterVoice: vi.fn(), readBreezeVoice: vi.fn(), readVoiceBinding: vi.fn() }));

function setUp({ state = 'ready', visible = true, language = 'zh' as string | null } = {}) {
  vi.mocked(agentd.get).mockResolvedValue({ items: { voice: { state, reason: null } } });
  vi.spyOn(getBridge().app, 'runtime').mockResolvedValue({ visibility: { hidden: !visible } } as never);
  vi.mocked(agentd.readCharacterVoice).mockResolvedValue({ tuning: { loudness_db: null }, language } as never);
  vi.mocked(agentd.readBreezeVoice).mockResolvedValue({ tuning: {} } as never);
  vi.mocked(agentd.readVoiceBinding).mockResolvedValue(null as never);
  vi.mocked(agentd.previewVoice).mockResolvedValue({ ok: true, reason: null, first_audio_ms: 1, total_ms: 1, audio_ms: 1000, rtf: 0.2, sample_rate: 24000, pcm_base64: 'AAAA' });
}
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  played.length = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([['muted', { state: 'configured' }], ['off', { state: 'unavailable' }], ['hidden', { visible: false }], ['speaking another language', { language: 'en' }], ['of no known language', { language: null }]])(
  'she stays silent while %s',
  async (_, over) => {
    setUp(over);
    expect(await narrator(createQueryClient(), 'a', 1)).toBeNull();
  },
);

it('plays her line, but not one stopped before its audio came, nor one asked after she is hidden or muted', async () => {
  setUp();
  const n = (await narrator(createQueryClient(), 'a', 1))!;
  n.say('一');
  await vi.waitFor(() => expect(played).toHaveLength(1));
  n.say('二');
  n.stop();
  await settle();
  setUp({ visible: false });
  n.say('三');
  await settle();
  setUp({ state: 'configured' });
  n.say('四');
  await settle();
  expect(played).toHaveLength(1);
});
