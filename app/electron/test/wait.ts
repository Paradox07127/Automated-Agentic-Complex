// Waiting helpers the tests share.
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Lets `turns` setImmediate turns pass, so queued promise work and I/O callbacks run. */
export async function settle(turns = 1): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise((r) => setImmediate(r));
}

/** Polls `predicate` every 10 ms for up to `seconds`, with a last check at the deadline. */
export async function until(seconds: number, predicate: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(10);
  }
  return predicate();
}
