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

/** `data`, an audio file Chromium decodes, as s16 mono at `rate`; rejects for any other. */
export async function decodeMono(data: ArrayBuffer, rate: number): Promise<Int16Array> {
  const buf = await new OfflineAudioContext(1, 1, rate).decodeAudioData(data);
  const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  return Int16Array.from({ length: buf.length }, (_, i) => {
    const v = channels.reduce((sum, c) => sum + c[i]!, 0) / channels.length;
    return Math.round(Math.min(1, Math.max(-1, v)) * 32767);
  });
}

export function toBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The desktop's speaker gain (agentd's speech.begin `gain`): 语音音量 times 响度补偿 as an amplitude factor, within 0 to 4. */
export const speechGain = (volume: number, loudnessDb: number | null) => Math.min(4, Math.max(0, volume * 10 ** ((loudnessDb ?? 0) / 20)));
