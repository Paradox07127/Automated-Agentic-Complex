// The drone's and the water's sounds under game-ui/water/ (audio.json), at 射流无人机音量.
import { getBridge } from '../../../bridge';
import { playOnSpeaker } from '../../../data/speaker';
import { get } from './drone';

type Cue = 'enter' | 'leave' | 'start' | 'stop';
type Loop = 'stream' | 'landing';
/** A cue is layers played together, each a list of takes one of which is picked. */
type Sounds = Record<Cue | Loop, string[][]>;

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
  private readonly route = () => void (this.routed = playOnSpeaker(this.ctx).catch((e: unknown) => console.error('setting the speaker failed', e)));
  /** The last cue asked for of each two opposites. */
  private readonly last = new Map<'drone' | 'jet', object>();

  constructor() {
    const { settings } = getBridge();
    this.out.gain.value = 0;
    this.out.connect(this.ctx.destination);
    const level = () => settings.read().then(({ saved }) => {
      this.out.gain.value = typeof saved.waterVolume === 'number' ? saved.waterVolume : 1;
    }).catch((e: unknown) => console.warn('the water volume was not read', e));
    this.offSettings = settings.onChange(({ ids }) => {
      if (ids.includes('waterVolume')) void level();
      if (ids.includes('soundOutput')) this.route();
    });
    navigator.mediaDevices?.addEventListener('devicechange', this.route);
    this.route();
    this.ready = Promise.all([this.load(), level()]).then(([loaded]) => loaded).catch((e: unknown) => {
      console.warn('no water sounds', e);
      return null;
    });
  }

  private async load() {
    const sounds = (await get('audio.json').then((r) => r.json())) as Sounds;
    const buffers = new Map<string, AudioBuffer>();
    await Promise.all([...new Set(Object.values(sounds).flat(2))].map((p) => get(p).then((f) => f.arrayBuffer()).then((data) => this.ctx.decodeAudioData(data))
      .then((buffer) => buffers.set(p, buffer), (e: unknown) => console.warn('a water sound is missing', p, e))));
    return { sounds, buffers };
  }

  /** Once the sounds are read and go to 声音输出设备. */
  private when(use: (r: { sounds: Sounds; buffers: Map<string, AudioBuffer> }) => void): void {
    void this.ready.then(async (r) => {
      await this.routed;
      if (r && !this.gone) use(r);
    });
  }

  play(cue: Cue): void {
    const pair = cue === 'enter' || cue === 'leave' ? 'drone' : 'jet', mine = {};
    this.last.set(pair, mine);
    this.when((r) => {
      // It waited for the sounds and is over.
      if (this.last.get(pair) !== mine) return;
      for (const takes of r.sounds[cue]) {
        const buffer = r.buffers.get(takes[Math.floor(Math.random() * takes.length)]!);
        if (buffer) this.source(buffer, this.out).start();
      }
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
    navigator.mediaDevices?.removeEventListener('devicechange', this.route);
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
      const gain = this.ctx.createGain(), buffer = r.buffers.get(r.sounds[name][0]![0]!);
      if (!buffer) return;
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
