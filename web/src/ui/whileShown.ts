/** Calls `tick` every `ms` while the page shows, and at once as it shows again; gives what stops it. */
export function whileShown(tick: () => void, ms: number): () => void {
  let id: ReturnType<typeof setInterval> | undefined;
  const run = () => {
    id = setInterval(tick, ms);
  };
  const sync = () => {
    clearInterval(id);
    if (document.hidden) return;
    // First, so that a tick that stops it all stops this one too.
    run();
    tick();
  };
  if (!document.hidden) run();
  document.addEventListener('visibilitychange', sync);
  return () => {
    clearInterval(id);
    document.removeEventListener('visibilitychange', sync);
  };
}
