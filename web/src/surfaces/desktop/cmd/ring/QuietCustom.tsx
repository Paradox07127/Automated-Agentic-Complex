import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from '../../../../ui';
import { DeskRow } from '../../DeskPanel';
import panel from '../../DeskPanel.module.css';
import styles from './RingSlot.module.css';

const MIN = 1;
const MAX = 1440;

/** The typed minutes when they are whole minutes agentd takes, in plain or full-width digits, bare or grouped in thousands
 *  by commas; else null. */
function customMinutes(text: string): number | null {
  const typed = text.normalize('NFKC').trim();
  const n = /^(\d+|\d{1,3}(,\d{3})+)$/.test(typed) ? Number(typed.replace(/,/g, '')) : NaN;
  return n >= MIN && n <= MAX ? n : null;
}

/** 免打扰's 自定义时长 in the wheel's place: the box takes the keys, whole minutes agentd takes (1–1440) start 免打扰 by 开始免打扰
 *  or Enter, anything else greys it with why; 取消 or Esc goes back to the level. `busy`: a pick is out, so none is taken. */
export function QuietCustom({ busy, onStart, onBack }: { busy: boolean; onStart: (minutes: number) => void; onBack: () => void }) {
  const { t } = useTranslation(['surfaces', 'common']);
  const [text, setText] = useState('90');
  const minutes = customMinutes(text);
  const box = useRef<HTMLInputElement>(null);
  // The wheel it replaced had the keys.
  useLayoutEffect(() => {
    box.current?.focus({ preventScroll: true });
    box.current?.select();
  }, []);
  const start = () => {
    if (minutes !== null && !busy) onStart(minutes);
  };
  const key = (e: KeyboardEvent) => {
    // A held key (the Enter that opened the card, still down) and an input method's commit are not picks.
    if (e.repeat || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') onBack();
    else if (e.key === 'Enter' && e.target === box.current) start();
    else return;
    e.preventDefault();
  };
  return (
    <section className={`${panel.panel} ${styles.custom}`} data-region="" data-theme="dark" aria-label={t('ring.customTitle')} onKeyDown={key}>
      <DeskRow
        label={t('ring.customTitle')}
        value={
          <label className={panel.box} style={{ '--chars': '4.5ch' } as CSSProperties}>
            <input
              ref={box}
              role="spinbutton"
              aria-label={t('ring.customBox')}
              aria-valuemin={MIN}
              aria-valuemax={MAX}
              aria-valuenow={minutes ?? undefined}
              aria-invalid={minutes === null || undefined}
              inputMode="numeric"
              autoComplete="off"
              value={text}
              onChange={(e) => setText(e.currentTarget.value)}
            />
            <small>{t('ring.minutes')}</small>
          </label>
        }
      />
      <div className={panel.foot}>
        <Btn size="sm" variant="secondary" onClick={onBack}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn size="sm" variant="primary" loading={busy} disabled={minutes === null} disabledReason={t('ring.customInvalid')} onClick={start}>
          {t('ring.quietStart')}
        </Btn>
      </div>
    </section>
  );
}
