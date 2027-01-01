import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { LyricLine } from '../../../../protocol/ui-bridge/motion.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { fxCalm } from '../../ui/fx/motion';
import styles from './Lyrics.module.css';

/** A report this much behind the clock came late on its way; one further back is of another place in the dance. */
const LATE_S = 0.1;

export interface LyricsClock {
  /** The second of the lyrics at which the dance starts. */
  offsetS: number;
  /** How fast the dance plays. */
  rate: number;
  /** Where the last report has the dance, an object of its own for each; null while there is none. */
  at: { t: number; paused: boolean } | null;
}

/** Calls `show` with the second of the lyrics that is sung, which goes on between the reports: again after the seconds it returns, 0 for the next frame,
 *  and when `deps` change. */
export function useLyricsClock({ offsetS, rate, at }: LyricsClock, show: (t: number) => number, deps: unknown[]) {
  const clock = useRef<{ at: LyricsClock['at']; t: number; seen: number; speed: number } | null>(null);
  useEffect(() => {
    const read = () => clock.current!.t + ((performance.now() - clock.current!.seen) / 1000) * clock.current!.speed;
    const was = clock.current && { ...clock.current, t: read() };
    clock.current = null;
    if (at === null) return;
    const goesOn = was !== null && (at === was.at || (was.speed > 0 && !at.paused && at.t <= was.t && was.t - at.t < LATE_S));
    clock.current = { at, t: goesOn ? was.t : at.t, seen: performance.now(), speed: at.paused ? 0 : rate };
    let frame = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const wait = show(read() + offsetS);
      if (at.paused || wait === Infinity) return;
      if (wait === 0) frame = requestAnimationFrame(tick);
      else timer = setTimeout(tick, Math.min((wait * 1000) / rate, 2 ** 31 - 1));
    };
    tick();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [at, rate, offsetS, ...deps]);
}

const linesAt = (lines: LyricLine[], t: number) => lines.filter((l) => l.from <= t && t < (l.to ?? Infinity));

/** Seconds until what shows at `t` changes: 0 while words are sung, Infinity for the rest of the dance. */
const untilChange = (lines: LyricLine[], t: number) => {
  const sung = !fxCalm() && linesAt(lines, t).some((l) => l.rows.some((r) => r.words && t < r.words.at(-1)![1]));
  if (sung) return 0;
  let next = Infinity;
  for (const l of lines) for (const s of [l.from, l.to ?? Infinity]) if (s > t && s < next) next = s;
  return next - t;
};

/** The lines of a dance's lyrics that are sung now, the latest at the foot, with the words so far filled where the lyrics have their times. The clock goes on between the reports. */
export function Lyrics({ lines, ...clock }: LyricsClock & { lines: LyricLine[] }) {
  // `told`: `now` is of this dance; false until its clock has told one, while `now` is still of the dance before.
  const [{ now, told }, setNow] = useState({ now: 0, told: false });
  if (told && !clock.at) setNow({ now, told: false });
  useLyricsClock(clock, (t) => (setNow({ now: t, told: true }), untilChange(lines, t)), [lines]);

  const shown = clock.at && told ? linesAt(lines, now) : [], starts = shown.map((l) => l.from).join();
  const [turn, setTurn] = useState<{ starts: string; shown: LyricLine[]; before: LyricLine[] }>({ starts: '', shown: [], before: [] });
  if (starts !== turn.starts) setTurn({ starts, shown, before: turn.shown });
  const calm = fxCalm();
  return (
    <div className={styles.lyrics} data-lyrics="" data-calm={calm || undefined}>
      {!calm && turn.before.length > 0 && (
        // A line that goes on keeps its room here, so that those that end fade out where they were.
        <div className={styles.lines} data-out="" aria-hidden="true">
          {turn.before.map((l) => <Line key={l.from} line={l} now={now} words end={shown.some((s) => s.from === l.from) ? 'room' : 'out'} />)}
        </div>
      )}
      {shown.length > 0 && <div className={styles.lines}>{shown.map((l) => <Line key={l.from} line={l} now={now} words={!calm} />)}</div>}
    </div>
  );
}

function Line({ line, now, words, end }: { line: LyricLine; now: number; words: boolean; end?: 'out' | 'room' }) {
  return (
    <p className={styles.line} data-end={end}>
      {line.rows.map((row, i) => (
        <span key={i} className={styles.row}>
          <span className={styles.text}>{row.words?.map(([, , text], n) => <i key={n}>{text}</i>) ?? row.text}</span>
          {words && row.words && (
            <span className={styles.sung} aria-hidden="true">
              {row.words.map(([from, to, text], n) => (
                <i key={n} style={{ '--sung': `${clamp((now - from) / Math.max(to - from, 0.001), 0, 1) * 100}%` } as CSSProperties}>
                  {text}
                </i>
              ))}
            </span>
          )}
        </span>
      ))}
    </p>
  );
}
