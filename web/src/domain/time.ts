// Time formatting shared by every readout. Inputs are epoch ms or durations in ms.
import i18next from '../i18n';

/** Two digits, zero-padded: `07`. */
export const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local wall clock: `14:32`, or `14:32:04` with seconds. */
export function formatClock(at: number, opts: { seconds?: boolean } = {}): string {
  const d = new Date(at);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return opts.seconds ? `${hm}:${pad2(d.getSeconds())}` : hm;
}

/** Next 07:00 local after `now`: 免打扰's 到明早. */
export function nextMorning(now: number): number {
  const d = new Date(now);
  d.setHours(7, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Local calendar day `2026-10-29`, as agentd's `?date=` takes it. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** The local midnight that starts `at`'s calendar day. */
export function localMidnight(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Live running counter: `00:42`, `09:55`, `1:02:03`. Floors, so a longer span never prints smaller. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = pad2(Math.floor((s % 3600) / 60));
  const ss = pad2(s % 60);
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Static duration: `42 秒`, `6 分`, `1 小时 12 分`; with `seconds`: `6 分 05 秒`. Floors like `formatElapsed`. */
export function formatDuration(ms: number, opts: { seconds?: boolean } = {}): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return i18next.t('domain:time.duration.seconds', { count: s });
  const m = Math.floor(s / 60);
  if (m < 60) {
    return opts.seconds
      ? i18next.t('domain:time.duration.minutesSeconds', { minutes: m, seconds: pad2(s % 60) })
      : i18next.t('domain:time.duration.minutes', { count: m });
  }
  return i18next.t('domain:time.duration.hoursMinutes', { hours: Math.floor(m / 60), minutes: m % 60 });
}

/** Time ago in its largest whole unit: `刚刚`, `6 分前`, `3 小时前`, `22 天前`. Floors. */
export function formatAgo(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return i18next.t('domain:time.ago.justNow');
  if (m < 60) return i18next.t('domain:time.ago.minutes', { count: m });
  const h = Math.floor(m / 60);
  return h < 24 ? i18next.t('domain:time.ago.hours', { count: h }) : i18next.t('domain:time.ago.days', { count: Math.floor(h / 24) });
}

/** Sub-second precision readout: `880 ms`, `1.2 s`, `42 s`. */
export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`;
}

/** Countdown text: `剩余 41 秒`, `剩余 2 分 05 秒`, `已超时`; null means no deadline. A part second left still counts as one. */
export function formatRemaining(secondsLeft: number | null | undefined): string {
  if (secondsLeft == null) return i18next.t('domain:time.remaining.unlimited');
  if (secondsLeft <= 0) return i18next.t('domain:time.remaining.over');
  const s = Math.ceil(secondsLeft);
  if (s < 60) return i18next.t('domain:time.remaining.seconds', { count: s });
  return i18next.t('domain:time.remaining.minutesSeconds', { minutes: Math.floor(s / 60), seconds: pad2(s % 60) });
}

/** Remaining time is short enough to switch to danger (≤ 10 s). */
export function isUrgent(secondsLeft: number | null | undefined): boolean {
  return secondsLeft != null && secondsLeft <= 10;
}
