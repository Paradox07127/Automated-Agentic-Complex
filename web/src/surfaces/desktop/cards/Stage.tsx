// What both games lay over the table between its steps: the banner that names a phase, and the seats as a game opens. Both
// go by themselves.
import { Avatar } from './Avatar';
import s from './Stage.module.css';

/** `late`: after the seats have been named. */
export function Banner({ title, sub, late }: { title: string; sub?: string | undefined; late?: boolean }) {
  return <p className={s.banner} data-late={late || undefined} aria-live="polite"><b>{title}</b>{sub && <span>{sub}</span>}</p>;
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
