// The only place wire times become epoch ms and back. agentd sends epoch seconds (float) or ISO with an offset.
import { localIso } from '../../../protocol/ui-bridge/time.mts';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const secToMs = (s: number): number => Math.round(s * 1000);

export const secToMsOrNull = (s: number | null | undefined): number | null => (s == null ? null : secToMs(s));

export function isoToMs(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`not an ISO time: ${iso}`);
  return ms;
}

export const isoToMsOrNull = (iso: string | null | undefined): number | null => (iso == null ? null : isoToMs(iso));

/** Request value for fields agentd reads as epoch seconds (quiet `until`, `?since=`). */
export const msToEpochSec = (ms: number): number => Math.floor(ms / 1000);

/** Local time with offset and milliseconds, as server.py `_iso` writes it (`/trace/turns?since=`). */
export const isoWithOffset = (ms: number): string => localIso(ms, new Date(ms).getTimezoneOffset(), true);
