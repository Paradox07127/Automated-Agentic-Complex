import type { AttentionSample } from '../src/common/attention.ts';
import type { HelperFailure } from '../src/common/push-to-talk.ts';

/** An attention sample of TextEdit in front with nothing else going on, but `over`. */
export const attentionSample = (over: Partial<AttentionSample> = {}): AttentionSample => ({
  ts: 0, front: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null }, frontIncognito: false,
  mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false, cameraActive: false,
  micActive: false, callApp: false, userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null, frontVideo: null, frontGpu: null,
  screenCaptured: false, screenMode: null, frontBounds: null, ...over,
});

/** A fake helper's answer to any op: a test gives only the result fields the code under test reads. */
export type FakeAnswer = { ok: true; result: any } | HelperFailure;
export const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
export const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });

/** The `secure_input` a helper gives to each `attention.sample` in turn, its last answer repeating; `known` is whether the
 *  shell may take it as no secure input. The shell asks once more after a null and no further, so a third answer is never
 *  reached by one check. */
export const SECURE_READINGS: readonly { answers: readonly (boolean | null)[]; known: boolean }[] = [
  { answers: [true], known: false },
  { answers: [false], known: true },
  { answers: [null], known: false },
  { answers: [null, false], known: true },
  { answers: [null, true], known: false },
  { answers: [null, null, false], known: false },
];

/** Each call gives the next of `answers`, the last one repeating. */
export function secureAnswers(answers: readonly (boolean | null)[]): () => boolean | null {
  let i = 0;
  return () => answers[Math.min(i++, answers.length - 1)];
}
