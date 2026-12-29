// What both games lay over the table between its steps: the banner that names a phase, and the seats as a game opens. Both
// go by themselves.
import { useEffect, useState, type CSSProperties } from 'react';
import { Avatar } from './Avatar';
import { hud } from './gameUi';
import { cue } from './sound';
import s from './Stage.module.css';

/** `late`: after the seats have been named. */
export function Banner({ title, sub, late, tone }: { title: string; sub?: string | undefined; late?: boolean; tone?: 'round' | 'state' }) {
  return <p className={s.banner} data-tone={tone} data-late={late || undefined} aria-live="polite"><b>{title}</b>{sub && <span>{sub}</span>}</p>;
}

export function Intro({ seats, firstLabel }: { seats: { key: string; name: string; head?: string | undefined; first: boolean }[]; firstLabel?: string }) {
  return <ul className={s.intro}>
    {seats.map((seat) => <li key={seat.key} data-first={seat.first || undefined}>
      <Avatar src={seat.head} className={s.head} />
      <b>{seat.name}</b>
      {seat.first && firstLabel && <span>{firstLabel}</span>}
    </li>)}
  </ul>;
}

/** The pointer's spin over the seats, after the seats come in: at least this many steps in this long, each wait up to 3 times
 *  the first. */
const ENTER_MS = 417, SPIN_MS = 2000, MIN_STEPS = 12;

/** Twenty-one's draw of the first seat (CardGameRandomSeatNode): the rabbit spins the pointer round the seats, slower and
 *  slower, onto the one that starts. `seats` in the order it goes: below, left, above, right. */
export function Spin({ seats, firstLabel }: { seats: { key: string; name: string; head?: string | undefined; first: boolean; side: 'below' | 'left' | 'above' | 'right' }[]; firstLabel: string }) {
  const first = Math.max(0, seats.findIndex((seat) => seat.first));
  const steps = Math.ceil(MIN_STEPS / seats.length) * seats.length + first;
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (step >= steps) return;
    // Waits that grow evenly from 1 to 3 shares and add up to the spin.
    const wait = (SPIN_MS / (2 * steps)) * (1 + (2 * step) / (steps - 1));
    const timer = setTimeout(() => setStep(step + 1), step ? wait : ENTER_MS + wait);
    return () => clearTimeout(timer);
  }, [step, steps]);
  const done = step >= steps;
  useEffect(() => {
    if (done) cue('order');
  }, [done]);
  const at = seats[step % seats.length]!;
  const angle = { above: 0, right: 90, below: 180, left: 270 }[at.side];
  return (
    <div className={s.spin} data-done={done || undefined}>
      <span className={s.rabbit} aria-hidden="true">
        <img className={s.desk} src={hud('deco_hud_desk')} alt="" draggable={false} />
        <img className={s.pointer} src={hud('deco_hua_rabbit_point')} style={{ '--angle': `${angle}deg` } as CSSProperties} alt="" draggable={false} />
        <img className={s.figure} src={hud('deco_hud_rabbit')} alt="" draggable={false} />
        <img className={s.hand} src={hud('deco_hud_rabbit_hand')} alt="" draggable={false} />
      </span>
      <ul>
        {seats.map((seat) => (
          <li key={seat.key} data-side={seat.side} data-lit={seat === at || undefined} data-first={(done && seat.first) || undefined}>
            <Avatar src={seat.head} className={s.spinHead} />
            <b>{seat.name}</b>
            {done && seat.first && <span>{firstLabel}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
