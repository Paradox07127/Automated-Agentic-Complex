// Her lines in a tour, read in her voice through /voice/preview; no chat model is asked.
import type { QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { previewVoice, readBreezeVoice, readCharacterVoice, readVoiceBinding } from '../bridge/agentd';
import { CAPABILITIES_QUERY } from '../data/capabilities';
import { speechGain, toBuffer } from '../domain/pcm';
import type { WireCharacterVoice } from '../domain/wire';
import { language } from '../i18n';

export interface Narrator {
  /** Reads `text`; a line still loading or playing stops first. */
  say(text: string): void;
  stop(): void;
  close(): void;
}

type Clip = { pcm: string; rate: number };

/** By character, her voice settings and line: a tour seen again reads from here. A failed line is dropped, so it is asked again. */
const clips = new Map<string, Promise<Clip | null>>();

function clipOf(character: string, voice: WireCharacterVoice, setting: string, text: string): Promise<Clip | null> {
  const key = `${character}\n${setting}\n${text}`;
  let hit = clips.get(key);
  if (!hit) {
    hit = previewVoice({ character, text, tuning: voice.tuning }).then(
      (r) => (r.ok && r.pcm_base64 != null && r.sample_rate != null ? { pcm: r.pcm_base64, rate: r.sample_rate } : null),
      () => null,
    );
    clips.set(key, hit);
    void hit.then((c) => c ?? clips.delete(key));
  }
  return hit;
}

/** Whether she may speak now: 语音 is ready (not off, muted or missing its model) and she shows. */
async function maySpeak(client: QueryClient): Promise<boolean> {
  const caps = await client.fetchQuery({ ...CAPABILITIES_QUERY, staleTime: 0 });
  const state = caps.items.voice?.state;
  return (state === 'ready' || state === 'degraded') && !(await getBridge().app.runtime()).visibility.hidden;
}

/** `zh` of `zh-Hans` or `zh_CN`. */
const base = (tag: string): string => tag.toLowerCase().split(/[-_]/)[0]!;

/**
 * `character`'s narrator, or null when she would stay silent: she may not speak now (see maySpeak), or her voice speaks another
 * language than the display's. Each line asks maySpeak again, so muting or hiding her mid-tour silences the next one.
 */
export async function narrator(client: QueryClient, character: string, volume: number): Promise<Narrator | null> {
  if (!(await maySpeak(client))) return null;
  const voice = await readCharacterVoice(character);
  if (voice.language == null || base(voice.language) !== base(language())) return null;
  // Breeze synthesizes with its own settings, which GET /voice leaves out.
  const [breeze, bound] = await Promise.all([readBreezeVoice(character), readVoiceBinding(character)]);
  const setting = JSON.stringify([voice, breeze.tuning, bound?.voiceId ?? null]);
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
      void maySpeak(client).then(
        async (may) => {
          const clip = may ? await clipOf(character, voice, setting, text) : null;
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
        },
        (e) => console.warn('guide narrator failed', e),
      );
    },
    stop,
    close() {
      stop();
      void ctx?.close();
      ctx = null;
    },
  };
}
