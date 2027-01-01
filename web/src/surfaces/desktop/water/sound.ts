// The drone's and the water's sounds under game-ui/water/ (audio.json), at 射流无人机音量.
import { getBridge } from '../../../bridge';
import { playOnSpeaker } from '../../../data/speaker';

type Cue = 'enter' | 'leave' | 'start' | 'stop';
type Loop = 'stream' | 'landing';
/** A cue is layers played together, each a list of takes one of which is picked. */
type Sounds = Record<Cue | Loop, string[][]>;

const BASE = '/game-ui/water/';
/** Seconds a loop comes in and goes out. */
const FADE = 0.12;

export class WaterSound {
  private readonly ctx = new AudioContext();
  private readonly out = this.ctx.createGain();
  private readonly ready: Promise<{ sounds: Sounds; buffers: Map<string, AudioBuffer> } | null>;
  private readonly loops = new Map<Loop, { source: AudioBufferSourceNode; gain: GainNode }>();
  private readonly wanted = new Set<Loop>();
  private routed: Promise<void> = Promise.resolve();
  private on = false;
  private gone = false;
  private readonly offSettings: () => void;

  constructor() {
    const { settings } = getBridge();
    this.out.gain.value = 0;
    this.out.connect(this.ctx.destination);
    const level = () => settings.read().then(({ saved }) => {
      this.out.gain.value = typeof saved.waterVolume === 'number' ? saved.waterVolume : 1;
    });
    const speaker = () => void (this.routed = playOnSpeaker(this.ctx).catch((e: unknown) => console.error('setting the speaker failed', e)));
    this.offSettings = settings.onChange(({ ids }) => {
      if (ids.includes('waterVolume')) void level();
      if (ids.includes('soundOutput')) speaker();
    });
    speaker();
    this.ready = Promise.all([this.load(), level()]).then(([loaded]) => loaded).catch((e: unknown) => {
      console.warn('no water sounds', e);
      return null;
    });
  }

  private async load() {
    const sounds = (await fetch(`${BASE}audio.json`).then((r) => r.json())) as Sounds;
    const paths = [...new Set(Object.values(sounds).flat(2))];
    const buffers = await Promise.all(paths.map((p) => fetch(BASE + p).then((f) => f.arrayBuffer()).then((data) => this.ctx.decodeAudioData(data))));
    return { sounds, buffers: new Map(paths.map((p, i) => [p, buffers[i]!])) };
  }

  /** Once the sounds are read and go to 声音输出设备. */
  private when(use: (r: { sounds: Sounds; buffers: Map<string, AudioBuffer> }) => void): void {
    void this.ready.then(async (r) => {
      await this.routed;
      if (r && !this.gone) use(r);
    });
  }

  play(cue: Cue): void {
    this.when((r) => {
      for (const takes of r.sounds[cue]) this.source(r.buffers.get(takes[Math.floor(Math.random() * takes.length)]!)!, this.out).start();
    });
  }

  spraying(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.play(on ? 'start' : 'stop');
    this.loop('stream', on);
  }

  landing(on: boolean): void {
    this.loop('landing', on);
  }

  stop(): void {
    this.gone = true;
    this.offSettings();
    void this.ctx.close();
  }

  private source(buffer: AudioBuffer, to: AudioNode): AudioBufferSourceNode {
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(to);
    return source;
  }

  private loop(name: Loop, on: boolean): void {
    if (on) this.wanted.add(name);
    else this.wanted.delete(name);
    this.when((r) => {
      const plays = this.loops.get(name), wanted = this.wanted.has(name);
      if (wanted === (plays !== undefined)) return;
      const now = this.ctx.currentTime;
      if (plays) {
        this.loops.delete(name);
        plays.gain.gain.setTargetAtTime(0, now, FADE / 3);
        plays.source.stop(now + FADE * 2);
        return;
      }
      const gain = this.ctx.createGain(), buffer = r.buffers.get(r.sounds[name][0]![0]!)!;
      gain.gain.value = 0;
      gain.gain.setTargetAtTime(1, now, FADE / 3);
      gain.connect(this.out);
      const source = this.source(buffer, gain);
      source.loop = true;
      // Not the same stretch at every press.
      source.start(0, Math.random() * buffer.duration);
      this.loops.set(name, { source, gain });
    });
  }
}
