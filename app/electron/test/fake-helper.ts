import type { HelperFailure } from '../src/common/push-to-talk.ts';

/** A fake helper's answer to any op: a test gives only the result fields the code under test reads. */
export type FakeAnswer = { ok: true; result: any } | HelperFailure;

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
