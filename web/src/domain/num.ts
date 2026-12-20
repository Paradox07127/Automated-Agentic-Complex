// The fps readout keeps no decimals, so its text width stays put between updates.

/** `60`; `—` without a value. */
export function fpsReadout(v: number | null | undefined): string {
  return v == null || Number.isNaN(v) ? '—' : String(Math.round(v));
}

/** Token counts as `12k` or `1.5M`. */
export const formatTokens = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1000)}k`);
