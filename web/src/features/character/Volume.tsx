import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconBtn, Slider } from '../../ui';
import styles from './Volume.module.css';

/** The music's level: the key mutes it and brings the level before back. `onChange` runs one save at a time; the last value wins. */
export function Volume({ value, onChange }: { value: number; onChange: (v: number) => Promise<unknown> }) {
  const { t } = useTranslation('features');
  // What the user has set and is not saved yet.
  const [own, setOwn] = useState<number | null>(null);
  const wanted = useRef<number | null>(null);
  const saving = useRef(false);
  const before = useRef(1);
  const shown = own ?? value;
  useEffect(() => {
    if (shown > 0) before.current = shown;
  }, [shown]);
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
  const off = shown === 0;
  return (
    <span className={styles.volume}>
      <IconBtn size="sm" icon={off ? 'muted' : 'sound'} pressed={off} label={t(off ? 'character.transport.unmute' : 'character.transport.mute')} onClick={() => void set(off ? before.current : 0)} />
      <Slider label={t('character.transport.volume')} min={0} max={100} unit="%" value={Math.round(shown * 100)} onChange={(v) => void set(v / 100)} />
    </span>
  );
}
