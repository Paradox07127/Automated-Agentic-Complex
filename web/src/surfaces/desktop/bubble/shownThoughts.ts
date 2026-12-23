/** The ids of the thoughts already shown, newest last: the page is made anew each time native wakes the bubble. */
const SHOWN_THOUGHTS = 'ef.bubble.shownThoughts';
const KEEP_THOUGHTS = 32;

export const shownThoughts = (): string[] => JSON.parse(localStorage.getItem(SHOWN_THOUGHTS) ?? '[]');

export function keepShownThought(id: string): void {
  localStorage.setItem(SHOWN_THOUGHTS, JSON.stringify([...shownThoughts().filter((x) => x !== id), id].slice(-KEEP_THOUGHTS)));
}
