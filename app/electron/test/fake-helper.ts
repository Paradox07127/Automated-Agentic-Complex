import type { HelperFailure } from '../src/common/push-to-talk.ts';

/** A fake helper's answer to any op: a test gives only the result fields the code under test reads. */
export type FakeAnswer = { ok: true; result: any } | HelperFailure;
