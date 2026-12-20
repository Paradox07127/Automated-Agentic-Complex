// Local time text the pages and the shell both write.

/** Two digits, zero-padded: `07`. */
export const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local wall clock: `14:32`, or `14:32:04` with seconds. */
export function formatClock(at: number, opts: { seconds?: boolean } = {}): string {
  const d = new Date(at);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return opts.seconds ? `${hm}:${pad2(d.getSeconds())}` : hm;
}

/** An ISO 8601 time with the current time zone's offset: `2026-11-20T09:05:00+08:00`, with `millis` `09:05:00.123+08:00`.
 *  `offset` is Date.getTimezoneOffset's. */
export function localIso(ms: number, offset: number, millis = false): string {
  const d = new Date(ms - offset * 60_000);
  const zone = `${offset > 0 ? '-' : '+'}${pad2(Math.floor(Math.abs(offset) / 60))}:${pad2(Math.abs(offset) % 60)}`;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
    + `${millis ? `.${String(d.getUTCMilliseconds()).padStart(3, '0')}` : ''}${zone}`;
}
