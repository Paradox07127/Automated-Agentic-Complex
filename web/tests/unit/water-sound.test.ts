import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { FakeAudio, played } from './fakeAudio';

const route = { done: () => {} };
vi.mock('../../src/data/speaker', () => ({
  playOnSpeaker: (audio: FakeAudio) => new Promise<void>((done) => (route.done = () => {
    audio.sinkId = 'headphones';
    done();
  })),
}));
afterEach(() => {
  played.length = 0;
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

it('plays nothing before the sound goes to the chosen speaker', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'stack', still: true });
  const takes = Object.fromEntries(['enter', 'leave', 'start', 'stop', 'stream', 'landing'].map((name) => [name, [[`${name}.ogg`]]]));
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => takes, arrayBuffer: async () => new ArrayBuffer(8) }));
  vi.stubGlobal('AudioContext', class extends FakeAudio {
    decodeAudioData = async () => ({ duration: 1 });
    createGain = () => ({ to: [], connect: (to: unknown) => to, gain: { value: 1, setTargetAtTime() {} } });
  });
  const { WaterSound } = await import('../../src/surfaces/desktop/water/sound');
  const sound = new WaterSound();
  sound.play('enter');
  sound.spraying(true);
  await new Promise((r) => setTimeout(r, 20));
  const early = played.length;
  route.done();
  await vi.waitFor(() => expect(played.length).toBe(3));
  expect([early, ...played.map((p) => p.sinkId)]).toEqual([0, 'headphones', 'headphones', 'headphones']);
});

it('plays the rest when one take cannot be read, and nothing that was over before the sounds were there', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'stack', still: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const takes = Object.fromEntries(['enter', 'leave', 'start', 'stop', 'stream', 'landing'].map((name) => [name, [[`${name}.ogg`]]]));
  let read = () => {};
  const reads = new Promise<void>((done) => (read = done));
  vi.stubGlobal('fetch', async (path: string) => {
    await reads;
    return { ok: !path.endsWith('leave.ogg'), status: 404, json: async () => takes, arrayBuffer: async () => path };
  });
  vi.stubGlobal('AudioContext', class extends FakeAudio {
    decodeAudioData = async (path: string) => ({ duration: 1, path });
    createGain = () => ({ to: [], connect: (to: unknown) => to, gain: { value: 1, setTargetAtTime() {} } });
  });
  const { WaterSound } = await import('../../src/surfaces/desktop/water/sound');
  const sound = new WaterSound();
  route.done();
  sound.play('enter');
  sound.spraying(true);
  sound.spraying(false);
  sound.play('leave');
  read();
  await vi.waitFor(() => expect(played.length).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 20));
  const heard = () => played.map(({ source }) => (source as unknown as { buffer: { path: string } }).buffer.path.split('/').at(-1));
  expect(heard()).toEqual(['stop.ogg']);
});
