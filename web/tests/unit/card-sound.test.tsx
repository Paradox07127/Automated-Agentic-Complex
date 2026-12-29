import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { SettingsChange } from '../../src/bridge/settings';
import type { CardRoom, WireGame } from '../../src/surfaces/desktop/cards/api';
import { useLandlordSound, useSoundSettings, useTwentyOneSound } from '../../src/surfaces/desktop/cards/sound';
import { FakeAudio, played } from './fakeAudio';

const CUES = ['shuffle21', 'shuffle3', 'deal3', 'draw', 'play', 'bomb', 'turn', 'round', 'bid', 'settle3'];
const AUDIO = {
  cues: Object.fromEntries(CUES.map((c) => [c, [[c]]])), music: { hall: 'hall', blackjack_normal: 'normal', landlord_normal: 'normal', landlord_score: 'score' },
  voices: { si: { zh: { start: 'hello', victory: 'won' } } },
};
/** A sound's name is its path, which its buffer keeps. */
class Audio extends FakeAudio {
  decodeAudioData = async (data: ArrayBuffer) => new TextDecoder().decode(data);
}
const reads = vi.fn<(path: string) => Promise<void>>();
let bridge: ReturnType<typeof createFakeBridge>;
let saved: Record<string, unknown>;
let changed: (c: SettingsChange) => void;
beforeEach(() => {
  bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  saved = {};
  played.length = 0;
  reads.mockReset().mockResolvedValue();
  vi.stubGlobal('AudioContext', Audio);
  vi.stubGlobal('fetch', async (url: string) => {
    const path = url.slice(url.lastIndexOf('/') + 1);
    if (path === 'audio.json') return new Response(JSON.stringify(AUDIO));
    await reads(path);
    return new Response(path);
  });
  vi.spyOn(bridge.settings, 'read').mockImplementation(async () => ({ saved }) as never);
  vi.spyOn(bridge.settings, 'onChange').mockImplementation((cb) => ((changed = cb), () => {}));
  vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { language: 'zh' } } as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));
const heard = () => played.map(({ source }) => (source as unknown as { buffer: string }).buffer).filter((name) => !['hall', 'normal', 'score'].includes(name));
const change = async (ids: SettingsChange['ids'], values: Record<string, unknown>) => {
  Object.assign(saved, values);
  changed({ ids });
  await settle();
};
type Step = { room: WireGame | CardRoom | null; who: string | undefined };
async function table(hook: (room: never, who: string | undefined) => void, first: Step) {
  const { rerender, unmount } = renderHook(({ room, who }: Step) => {
    hook(room as never, who);
    useSoundSettings();
  }, { initialProps: first });
  await settle();
  return { unmount, step: async (room: Step['room'], who: string | undefined = 'si') => (rerender({ room, who }), settle()) };
}
const game = (o: object) => ({ round: 1, turn: 1, phase: 'play', events: [], legal_actions: [], pending: null, winner: null, reveal_left_s: null, ...o }) as unknown as WireGame;
const start = { type: 'game_start', dealer: 'user' }, round = { type: 'round_start', round: 1 };
const deal = (o: object = {}) => ({ mode: 'landlord', phase: 'bid', deal: 1, history: [], landlord: null, winner: null, counts: [17, 17, 17], ...o }) as unknown as CardRoom;

it('says her opening line once it is known who she is, and gives the cues of the deal and of the first turn after the opening', async () => {
  const opening = game({ events: [start], reveal_left_s: 5 });
  const { step } = await table(useTwentyOneSound, { room: opening, who: undefined });
  await step(opening);
  await step(game({ events: [start], reveal_left_s: 3 }));
  expect(heard()).toEqual(['hello']);
  await step(game({ events: [start], legal_actions: ['hit', 'stand'] }));
  expect(heard()).toEqual(['hello', 'turn']);
});

it('keeps the first cues of a table that opens before the settings are read', async () => {
  await table(useLandlordSound, { room: deal(), who: 'si' });
  expect(heard().toSorted()).toEqual(['deal3', 'hello', 'shuffle3']);
});

it('deals the next landlord game with the sounds of the first', async () => {
  const { step } = await table(useLandlordSound, { room: deal({ phase: 'game_over', winner: 0, landlord: 0, counts: [0, 3, 3] }), who: 'si' });
  await step(deal());
  expect(heard().toSorted()).toEqual(['deal3', 'hello', 'shuffle3']);
  // Four of a rank sound as a bomb as the last cards too.
  await step(deal({ phase: 'trick', landlord: 0, counts: [4, 3, 3] }));
  await step(deal({ phase: 'game_over', winner: 0, landlord: 0, counts: [0, 3, 3], history: [{ seat: 0, action: 'play', cards: [0, 1, 2, 3] }] }));
  expect(heard().slice(3).toSorted()).toEqual(['bomb', 'settle3']);
});

it('starts nothing that is still read when the sounds are turned off, silences what plays, and reads a failed sound again', async () => {
  const { step } = await table(useTwentyOneSound, { room: null, who: 'si' });
  let read!: () => void;
  reads.mockImplementationOnce(() => new Promise((r) => (read = r)));
  await step(game({ events: [{ type: 'draw' }] }));
  await step(game({ events: [{ type: 'draw' }], turn: 2 }));
  await change(['cardSounds'], { cardSounds: false });
  read();
  await settle();
  expect(heard()).toEqual([]);
  await change(['cardSounds'], { cardSounds: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  reads.mockRejectedValueOnce(new Error('busy'));
  await step(game({ events: [round], turn: 3 }));
  const before = heard();
  await step(game({ events: [round], turn: 4 }));
  expect([before.length, heard().slice(before.length).toSorted()]).toEqual([1, ['round', 'shuffle21']]);
  expect(played.map(({ source }) => source.stopped)).not.toContain(true);
  await change(['cardSounds'], { cardSounds: false });
  expect(played.map(({ source }) => source.stopped)).toEqual(played.map(() => true));
});

it('reads the speaker once, and again only when another is chosen', async () => {
  const speakers = vi.spyOn(bridge.settings, 'speakers');
  saved.soundOutput = 'x';
  const { step } = await table(useTwentyOneSound, { room: null, who: 'si' });
  await step(game({ events: [{ type: 'draw' }], turn: 5 }));
  await step(game({ events: [{ type: 'draw' }], turn: 6 }));
  const once = speakers.mock.calls.length;
  await change(['cardVolume'], { cardVolume: 0.5 });
  expect(speakers.mock.calls.length).toBe(once);
  await change(['soundOutput'], { soundOutput: 'y' });
  expect(speakers.mock.calls.length).toBe(once + 1);
});
