import type { QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { previewVoice, readBreezeVoice, readCharacterVoice, readVoiceBinding } from '../bridge/agentd';
import type { DesktopPresenceResponse } from '../bridge/agentd-routes.generated';
import { CAPABILITIES_QUERY } from '../data/capabilities';
import { playOnSpeaker } from '../data/speaker';
import { speechGain, toBuffer } from '../domain/pcm';
import type { WireCharacterVoice } from '../domain/wire';
import { language } from '../i18n';

export interface Narrator {
  say(text: string): void;
  stop(): void;
  close(): void;
}

type Clip = { pcm: string; rate: number };

const clips = new Map<string, Promise<Clip | null>>();

function clipOf(character: string, voice: WireCharacterVoice, setting: string, text: string): Promise<Clip | null> {
  const key = `${character}\n${setting}\n${text}`;
  let hit = clips.get(key);
  if (!hit) {
    hit = previewVoice({ character, text, tuning: voice.tuning }).then(
      (r) => (r.ok && r.pcm_base64 != null && r.sample_rate != null ? { pcm: r.pcm_base64, rate: r.sample_rate } : null),
      (e) => (console.warn('guide narrator failed', e), null),
    );
    clips.set(key, hit);
    void hit.then((c) => c ?? clips.delete(key));
  }
  return hit;
}

async function maySpeak(client: QueryClient): Promise<boolean> {
  const caps = await client.fetchQuery({ ...CAPABILITIES_QUERY, staleTime: 0 });
  const state = caps.items.voice?.state;
  return caps.plugins.voice && (state === 'ready' || state === 'degraded') && !(await getBridge().app.runtime()).visibility.hidden;
}

const base = (tag: string): string => tag.toLowerCase().split(/[-_]/)[0]!;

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
  let asked = 0;
  const stop = () => {
    asked++;
    src?.stop();
    src = null;
  };
  // A line may still be loading or playing when permission to speak changes.
  let blocked = false;
  let muted = false;
  const leaveDesktop = getBridge().desktop.onState((s) => {
    blocked = s.hidden || !s.plugins.includes('voice') || s.character?.id !== character;
    if (blocked) stop();
  });
  const leaveFeed = getBridge().feed.subscribe((e) => {
    if (e.event !== 'presence') return;
    const { voice } = JSON.parse(e.data) as Partial<DesktopPresenceResponse>;
    if (!voice) return;
    muted = voice.muted;
    if (muted) stop();
  }, stop);
  return {
    say(text) {
      if (blocked || muted) return;
      stop();
      const n = asked;
      void maySpeak(client).then(
        async (may) => {
          if (!may || n !== asked) return;
          const clip = await clipOf(character, voice, setting, text);
          if (!clip || n !== asked) return;
          const audio = (ctx ??= new AudioContext());
          if (audio.state === 'suspended') void audio.resume();
          await playOnSpeaker(audio).catch((e) => console.error('setting the speaker failed', e));
          if (n !== asked) return;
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
      leaveDesktop();
      leaveFeed();
      blocked = true;
      stop();
      void ctx?.close();
      ctx = null;
    },
  };
}
