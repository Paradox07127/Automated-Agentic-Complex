// Her lines in a tour, read in her voice through /voice/preview; no chat model is asked.
import { getBridge } from '../bridge';
import { get, previewVoice, readCharacterVoice } from '../bridge/agentd';
import { speechGain, toBuffer } from '../domain/pcm';
import type { WireVoiceTuning } from '../domain/wire';
import { language } from '../i18n';
import { voiceLanguage } from '../domain/pcm';

export interface Narrator {
  /** Reads `text`; a line still loading or playing stops first. */
  say(text: string): void;
  stop(): void;
  close(): void;
}

type Clip = { pcm: string; rate: number };

/** By character and line, the newest KEPT: a tour seen again reads from here. A failed line is dropped, so it is asked again. */
const clips = new Map<string, Promise<Clip | null>>();
/** More lines than any tour has. */
const KEPT = 32;

function clipOf(character: string, text: string, tuning: WireVoiceTuning): Promise<Clip | null> {
  const key = `${character}\n${text}`;
  let hit = clips.get(key);
  if (!hit) {
    hit = previewVoice({ character, text, tuning }).then(
      (r) => (r.ok && r.pcm_base64 != null && r.sample_rate != null ? { pcm: r.pcm_base64, rate: r.sample_rate } : null),
      () => null,
    );
    clips.set(key, hit);
    if (clips.size > KEPT) clips.delete(clips.keys().next().value!);
    void hit.then((c) => c ?? clips.delete(key));
  }
  return hit;
}

/**
 * `character`'s narrator, or null when she would stay silent: 语音 not ready (off, muted, its model missing), she is hidden, or her
 * voice speaks another language than the display's.
 */
export async function narrator(character: string, volume: number): Promise<Narrator | null> {
  const caps = await get<{ items: Record<string, { state: string; reason: string | null } | undefined> }>('/capabilities');
  const state = caps.items.voice?.state;
  if (state !== 'ready' && state !== 'degraded') return null;
  if (!(await getBridge().avatar.state()).visible) return null;
  const voice = await readCharacterVoice(character);
  const ui = language();
  if (ui === 'en' || voiceLanguage(voice.language) !== (ui === 'ja' ? 'ja' : 'zh')) return null;
  const gain = speechGain(volume, voice.tuning.loudness_db);
  let ctx: AudioContext | null = null;
  let src: AudioBufferSourceNode | null = null;
  // Only the newest line plays.
  let asked = 0;
  const stop = () => {
    asked++;
    src?.stop();
    src = null;
  };
  return {
    say(text) {
      stop();
      const n = asked;
      void clipOf(character, text, voice.tuning).then((clip) => {
        if (!clip || n !== asked) return;
        const audio = (ctx ??= new AudioContext());
        if (audio.state === 'suspended') void audio.resume();
        const s = audio.createBufferSource();
        s.buffer = toBuffer(audio, clip.pcm, clip.rate);
        const amp = audio.createGain();
        amp.gain.value = gain;
        s.connect(amp);
        amp.connect(audio.destination);
        s.start();
        src = s;
      });
    },
    stop,
    close() {
      stop();
      void ctx?.close();
      ctx = null;
    },
  };
}
