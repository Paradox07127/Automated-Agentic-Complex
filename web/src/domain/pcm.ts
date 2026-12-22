// Her synthesized speech: the voice's language, and /voice/preview played in the page through Web Audio.

export type VoiceLanguage = 'zh' | 'ja' | 'en';

/** The voice's language from GET /characters/:id/voice; anything but Japanese or English reads the Chinese lines. */
export const voiceLanguage = (language: string | null): VoiceLanguage => {
  const l = language?.toLowerCase() ?? '';
  return l.startsWith('ja') ? 'ja' : l.startsWith('en') ? 'en' : 'zh';
};

/** Base64 s16le mono as a float AudioBuffer. */
export function toBuffer(audio: BaseAudioContext, pcm: string, rate: number): AudioBuffer {
  const bin = atob(pcm);
  const n = bin.length >> 1;
  const buf = audio.createBuffer(1, n, rate);
  const out = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
  }
  return buf;
}

/** The desktop's speaker gain (agentd's speech.begin `gain`): 语音音量 times 响度补偿 as an amplitude factor, within 0 to 4. */
export const speechGain = (volume: number, loudnessDb: number | null) => Math.min(4, Math.max(0, volume * 10 ** ((loudnessDb ?? 0) / 20)));
