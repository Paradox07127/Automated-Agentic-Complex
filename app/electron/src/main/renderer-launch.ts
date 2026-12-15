// The renderer's first launch as index.ts starts it: once start-up has what her launch place needs (the display keys on
// Windows), not before. A child launched earlier keeps `start` from launching her at that place.

export function rendererLaunch(renderer: { start(): void; startIfStopped(): void } | null): { launch(): void; agentdRunning(): void } {
  let launched = false;
  return {
    launch: () => {
      launched = true;
      renderer?.start();
    },
    /** agentd came up: a renderer that stopped after the first launch starts again. */
    agentdRunning: () => {
      if (launched) renderer?.startIfStopped();
    },
  };
}
