// `desktop.onState`'s `screens[].current`.

/** Her screen's id: her placement's display; null when unknown. */
export function currentScreen(placementDisplay: number | null): string | null {
  return placementDisplay === null ? null : String(placementDisplay);
}
