import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { IconBtn, Slider, type SliderProps } from '../../ui';
import { useAway } from '../../ui/popup';
import styles from './Volume.module.css';

/** The slider's height with the widest gap to its key, in CSS px. */
const ROOM = 180;
/** The slider stays this long once the pointer left it and its key. */
const LEAVE_MS = 600;

export interface Level { value: number; onChange: (v: number) => Promise<unknown> }

/** The level as the user moves it: `onChange` runs one save at a time; the last value wins. */
export function useLevel({ value, onChange }: Level) {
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
  return { shown, set };
}

/** The music's level behind its key. */
export function Volume({ onOpen, ...level }: Level & { onOpen?: (open: boolean) => void }) {
  const { t } = useTranslation('features');
  const { shown, set } = useLevel(level);
  const off = shown === 0;
  return (
    <SliderKey onOpen={onOpen} slider={{ label: t('character.transport.volume'), min: 0, max: 100, unit: '%', value: Math.round(shown * 100), onChange: (v) => void set(v / 100) }}>
      {(key) => <IconBtn {...key} size="sm" icon={off ? 'muted' : 'sound'} label={t(off ? 'character.transport.muted' : 'character.transport.volume')} />}
    </SliderKey>
  );
}

interface SliderKeyProps {
  slider: Omit<SliderProps, 'vertical'>;
  onOpen?: ((open: boolean) => void) | undefined;
  /** The key itself. */
  children: (key: { ref: Ref<HTMLButtonElement>; expanded: boolean; 'aria-controls'?: string; onClick: () => void }) => ReactNode;
}

/** A key that opens an upright slider over it, under it where the page has no room above. */
export function SliderKey({ slider, onOpen, children }: SliderKeyProps) {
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
  return (
    <span
      ref={root}
      className={styles.volume}
      onPointerEnter={stay}
      onPointerLeave={(e) => open && (e.buttons === 0 ? leave() : leaveAfterDrag())}
    >
      {children({ ref: key, expanded: open, ...(open && { 'aria-controls': id }), onClick: () => (open ? close() : setSide(key.current!.getBoundingClientRect().top < ROOM ? 'below' : 'above')) })}
      {side && (
        <span ref={pop} id={id} className={styles.pop} data-side={side} data-region="" data-theme="dark">
          <Slider vertical {...slider} />
        </span>
      )}
    </span>
  );
}
