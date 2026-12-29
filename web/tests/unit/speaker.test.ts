import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { playOnSpeaker } from '../../src/data/speaker';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('plays on the device of the very name, and two starts at once end on the newer choice', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const output = (deviceId: string, label: string) => ({ kind: 'audiooutput', deviceId, label });
  vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => [output('other', 'AirPods Pro (2)'), output('own', 'AirPods Pro')] } });
  vi.spyOn(bridge.settings, 'speakers').mockResolvedValue([{ id: 'pods', name: 'AirPods Pro', isDefault: false }]);
  const saved = (soundOutput: string) => ({ saved: { soundOutput }, statuses: {}, statusActions: {} }) as never;
  const audio = { sinkId: '', setSinkId: async (id: string) => { await new Promise((r) => setTimeout(r, id ? 20 : 0)); audio.sinkId = id; } };
  const play = () => playOnSpeaker(audio as unknown as AudioContext);
  const read = vi.spyOn(bridge.settings, 'read').mockResolvedValue(saved('pods'));
  await play();
  expect(audio.sinkId).toBe('own');
  audio.sinkId = '';
  read.mockResolvedValueOnce(saved('pods')).mockResolvedValueOnce(saved(''));
  await Promise.all([play(), play()]);
  expect(audio.sinkId).toBe('');
});
