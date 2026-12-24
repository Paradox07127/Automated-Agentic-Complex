// The fps readout keeps no decimals, so its text width stays put between updates.

/** `60`; `—` without a value. */
export function fpsReadout(v: number | null | undefined): string {
  return v == null || Number.isNaN(v) ? '—' : String(Math.round(v));
}

/** The number `formatTokens` writes with a k or M; null for text without one. */
export function parseTokens(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([km])$/i.exec(text.normalize('NFKC').trim());
  return m && Number(m[1]) * (m[2]!.toLowerCase() === 'k' ? 1000 : 1_000_000);
}

/** Token counts as `320`, `1.5k`, `12k` or `1.5M`. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = n < 10_000 ? +(n / 1000).toFixed(1) : Math.round(n / 1000);
  return k < 1000 ? `${k}k` : `${+(n / 1_000_000).toFixed(2)}M`;
}
