// The page clock: the wall clock under the shell; the fake bridge pins it to its fixtures' "now".
let pinned: number | undefined;

/** Called by the fake bridge when it loads, so countdowns and readouts match its data. */
export function pinClock(at: number): void {
  pinned = at;
}

export function appNow(): number {
  return window.agenticComplex ? Date.now() : (pinned ?? Date.now());
}

/** When a read landed (react-query's `dataUpdatedAt`) on the page clock; undefined before the first. */
export const readAtOf = (updatedAt: number): number | undefined => (updatedAt === 0 ? undefined : window.agenticComplex ? updatedAt : (pinned ?? updatedAt));
