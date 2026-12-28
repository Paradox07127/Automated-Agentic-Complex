import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconBtn, Slider } from '../../ui';
import { useAway } from '../../ui/popup';
import styles from './Volume.module.css';

/** The slider's height with the widest gap to its key, in CSS px. */
const ROOM = 180;
/** The slider stays this long once the pointer left it and its key. */
const LEAVE_MS = 600;

/** The music's level: the key opens an upright slider over it, under it where the page has no room above. `onChange` runs one save
 *  at a time; the last value wins. */
export function Volume({ value, onChange, onOpen }: { value: number; onChange: (v: number) => Promise<unknown>; onOpen?: (open: boolean) => void }) {
  const { t } = useTranslation('features');
  // What the user has set and is not saved yet.
  const [own, setOwn] = useState<number | null>(null);
  const wanted = useRef<number | null>(null);
  const saving = useRef(false);
  const shown = own ?? value;
  const set = async (v: number) => {
    wanted.current = v;
    setOwn(v);
    if (saving.current) return;
    saving.current = true;
    while (wanted.current !== null) {
      const next = wanted.current;
      wanted.current = null;
      await onChange(next);
    }
    saving.current = false;
    setOwn(null);
  };

  const [side, setSide] = useState<'above' | 'below' | null>(null);
  const open = side !== null;
  const root = useRef<HTMLSpanElement>(null);
  const key = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  /** Calls off the close that a leaving pointer began. */
  const calledOff = useRef(() => {});
  const id = useId();
  const stay = () => calledOff.current();
  const close = () => {
    stay();
    if (pop.current?.contains(document.activeElement)) key.current?.focus({ preventScroll: true });
    setSide(null);
  };
  const leave = () => {
    stay();
    const timer = setTimeout(close, LEAVE_MS);
    calledOff.current = () => clearTimeout(timer);
  };
  /** A drag may leave it; the leaving counts from its end. */
  const leaveAfterDrag = () => {
    stay();
    const ends = ['pointerup', 'pointercancel'] as const;
    ends.forEach((type) => window.addEventListener(type, leave));
    calledOff.current = () => ends.forEach((type) => window.removeEventListener(type, leave));
  };
  useAway(open, close, [root], key);
  useLayoutEffect(() => {
    if (open) pop.current!.querySelector('input')!.focus({ preventScroll: true });
    onOpen?.(open);
  }, [open]);
  useEffect(() => stay, []);
  const off = shown === 0;
  return (
    <span
      ref={root}
      className={styles.volume}
      onPointerEnter={stay}
      onPointerLeave={(e) => open && (e.buttons === 0 ? leave() : leaveAfterDrag())}
    >
      <IconBtn ref={key} size="sm" icon={off ? 'muted' : 'sound'} expanded={open} aria-controls={open ? id : undefined} label={t(off ? 'character.transport.muted' : 'character.transport.volume')}
        onClick={() => (open ? close() : setSide(key.current!.getBoundingClientRect().top < ROOM ? 'below' : 'above'))} />
      {side && (
        <span ref={pop} id={id} className={styles.pop} data-side={side} data-region="" data-theme="dark">
          <Slider vertical label={t('character.transport.volume')} min={0} max={100} unit="%" value={Math.round(shown * 100)} onChange={(v) => void set(v / 100)} />
        </span>
      )}
    </span>
  );
}
