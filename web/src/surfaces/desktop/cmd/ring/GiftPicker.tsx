import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { GIFTS_FILE, type Gift } from '../../../../../../protocol/ui-bridge/desktop.mts';
import type { UiLanguage } from '../../../../../../protocol/i18n/language.mts';
import { Btn } from '../../../../ui';
import panel from '../../DeskPanel.module.css';
import styles from './GiftPicker.module.css';

const FILE = `/game-ui/${GIFTS_FILE}`;

/** The gifts the app has pictures of; undefined until they are read, null in an app without the game's art. */
export function useGifts(): Gift[] | null | undefined {
  const [gifts, setGifts] = useState<Gift[] | null | undefined>(() => (document.documentElement.dataset.kit === undefined ? null : undefined));
  useEffect(() => {
    if (document.documentElement.dataset.kit === undefined) return;
    let live = true;
    void fetch(FILE).then((r) => r.json()).then((file: { gifts: Gift[] }) => live && setGifts(file.gifts)).catch((e: unknown) => {
      console.error('reading the gifts failed', e);
      if (live) setGifts(null);
    });
    return () => { live = false; };
  }, []);
  return gifts;
}

/** 送礼物's list in the wheel's place. `busy`: a pick is out, so none is taken. */
export function GiftPicker({ gifts, busy, onGive, onBack }: { gifts: Gift[]; busy: boolean; onGive: (gift: Gift, name: string) => void; onBack: () => void }) {
  const { t, i18n } = useTranslation(['surfaces', 'common']);
  const list = useRef<HTMLUListElement>(null);
  // The wheel it replaced had the keys.
  useLayoutEffect(() => list.current!.querySelector('button')?.focus({ preventScroll: true }), []);
  const key = (e: KeyboardEvent) => {
    // A held key: the Enter that opened the list, still down, would click the gift the focus is on now.
    if (e.key === 'Escape' && !e.repeat) onBack();
    else if (e.key !== 'Enter' || !e.repeat) return;
    e.preventDefault();
  };
  return (
    <section className={`${panel.panel} ${styles.picker}`} data-region="" data-theme="dark" aria-label={t('ring.gift')} onKeyDown={key}>
      <ul ref={list} className={styles.list}>
        {gifts.map((gift) => {
          const name = gift.name[i18n.language as UiLanguage];
          return (
            <li key={gift.id}>
              <button type="button" className={styles.gift} disabled={busy} onClick={() => onGive(gift, name)}>
                <img src={new URL(gift.icon, new URL(FILE, window.location.href)).href} alt="" draggable={false} />
                <span>{name}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className={panel.foot}>
        <Btn size="sm" variant="secondary" onClick={onBack}>
          {t('common:actions.cancel')}
        </Btn>
      </div>
    </section>
  );
}
