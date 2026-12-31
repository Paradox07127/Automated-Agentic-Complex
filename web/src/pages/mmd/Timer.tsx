import { useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { COUNT_IN_MAX, LEFT_MAX, type DancesChange, type DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { Icon, NumberField } from '../../ui';
import { useAway } from '../../ui/popup';
import styles from './Deck.module.css';

/** The count before a dance on the desktop and the dances until it stops, behind one key. */
export function Timer({ state, onChange }: { state: Pick<DancesState, 'countIn' | 'left'>; onChange: (c: DancesChange) => void }) {
  const { t } = useTranslation('mmd');
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null), key = useRef<HTMLButtonElement>(null);
  const id = useId();
  useAway(open, (e) => {
    // A field saves what is typed in it as it loses the focus. Escape is not to: the field is gone before the key takes the focus.
    if (e.type === 'pointerdown' && root.current!.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    flushSync(() => setOpen(false));
  }, [root], key);
  return (
    <span ref={root} className={styles.timer}>
      <button ref={key} type="button" className={styles.chip} aria-label={t('deck.timer')} title={t('deck.timer')} aria-expanded={open} aria-controls={open ? id : undefined} data-on={state.countIn > 0 || state.left !== null || undefined} onClick={() => setOpen(!open)}>
        <Icon name="timer" size={16} />
        {state.left !== null && state.left}
      </button>
      {open && (
        <span id={id} className={styles.timerPop} role="group" aria-label={t('deck.timer')}>
          <label>
            {t('deck.countIn')}
            <NumberField label={t('deck.countIn')} size="sm" int min={0} max={COUNT_IN_MAX} unit={t('import.seconds')} value={state.countIn} onChange={(v) => onChange({ op: 'countIn', seconds: v ?? 0 })} />
          </label>
          <label>
            {t('deck.stopAfter')}
            <NumberField label={t('deck.stopAfter')} size="sm" int nullable min={1} max={LEFT_MAX} {...(state.left !== null && { unit: t('deck.songs') })} value={state.left} onChange={(count) => onChange({ op: 'left', count })} />
          </label>
        </span>
      )}
    </span>
  );
}
