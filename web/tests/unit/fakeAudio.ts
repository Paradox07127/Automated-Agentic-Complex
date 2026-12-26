import type { WireVoiceTuning } from '../../src/domain/wire';

/** A voice tuning with every field left to the profile. */
export const UNSET_TUNING: WireVoiceTuning = { reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };

export type AudioNode = { gain?: { value: number }; to: unknown[]; connect: (to: unknown) => void };
const node = (more: object = {}): AudioNode => {
  const n: AudioNode = { ...more, to: [], connect: (to) => void n.to.push(to) };
  return n;
};

/** What each started source played through: the nodes it was connected to, and the context's destination. */
export const played: Array<{ source: AudioNode & { stopped: boolean }; destination: unknown }> = [];

/** The Web Audio context jsdom lacks: a source plays until the test ends it. */
export class FakeAudio {
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer = (_c: number, n: number, rate: number) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) });
  createBufferSource = () => {
    const source = Object.assign(node(), { stopped: false });
    return Object.assign(source, { stop: () => void (source.stopped = true), start: () => void played.push({ source, destination: this.destination }) });
  };
  createGain = () => node({ gain: { value: 1 } });
  resume = async () => void (this.state = 'running');
  suspend = async () => void (this.state = 'suspended');
  close = async () => {};
}
