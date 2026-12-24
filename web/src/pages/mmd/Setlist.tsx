import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, ReadIssue, SecHead } from '../../ui';
import { DarkRow } from '../../ui/game';
import { PlayBar } from '../../features/character/PlayBar';
import { length } from './Library';
import type { Setlist as SetlistState } from './useSetlist';
import styles from './Setlist.module.css';

interface SetlistCard {
  id: string;
  title: string;
  durationS: number | null;
}

interface SetlistProps {
  who: string;
  cards: SetlistCard[];
  list: SetlistState;
  /** Why the list cannot change or play now; null when it can. */
  blocked: string | null;
}

export function Setlist({ who, cards, list, blocked: off }: SetlistProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [drag, setDrag] = useState<number | null>(null);
  const { items, now } = list;
  const playOff = off ?? (items.length === 0 ? t('setlist.addFirst') : null);
  const total = cards.reduce((s, c) => s + (c.durationS ?? 0), 0);
  const drop = (to: number) => {
    if (drag == null || drag === to || off != null) return setDrag(null);
    const next = [...items];
    const [id] = next.splice(drag, 1);
    next.splice(to, 0, id!);
    setDrag(null);
    list.put(next);
  };
  const onKey = (i: number) => (e: KeyboardEvent<HTMLLIElement>) => {
    if (e.target !== e.currentTarget || off != null) return;
    const by = !e.altKey ? null : e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : null;
    if (by != null && i + by >= 0 && i + by < items.length) {
      e.preventDefault();
      list.move(i, by);
    } else if (e.key === 'Delete') {
      e.preventDefault();
      list.put(items.filter((x) => x !== items[i]));
    }
  };

  return (
    <section className={styles.band} aria-label={t('setlist.aria')} data-playlist="">
      <div className={styles.hd}>
        <SecHead title={t('setlist.titleOf', { name: who })} count={t('setlist.sum', { count: items.length, total: Number(total.toFixed(1)) })} variant="panel" hue="ink" />
      </div>
      <div className={styles.ctl}>
        <PlayBar size="sm" list modes={list.modes} onModes={list.setModes} modesOff={off != null} label={t(list.resume == null ? 'setlist.playAll' : 'setlist.playFromStart')} playing={now.playing} off={playOff} onPlay={list.toggle} onStop={list.toggle} />
        {list.resume != null && (
          <Btn size="sm" disabled={playOff != null} disabledReason={playOff ?? ''} onClick={list.goOn}>
            {t('setlist.goOn', { n: list.resume })}
          </Btn>
        )}
      </div>
      <ReadIssue shell q={list.source} what={t('reads.setlist')} />
      {cards.length === 0 ? (
        list.off == null && <p className={styles.ghost}>{t('setlist.empty')}</p>
      ) : (
        <ol className={styles.track} data-theme="dark" aria-label={t('setlist.tracks')}>
          {cards.map((c, i) => {
            const on = now.playing && now.id === c.id;
            return (
              <li
                key={c.id}
                className={styles.card}
                data-playlist-row={c.id}
                aria-current={on || undefined}
                data-drag={drag === i || undefined}
                tabIndex={0}
                draggable={off == null}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  setDrag(i);
                }}
                onDragOver={(e) => drag != null && e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(i);
                }}
                onDragEnd={() => setDrag(null)}
                onKeyDown={onKey(i)}
              >
                <DarkRow
                  compact
                  selected={on}
                  lead={<span className={styles.no}>{i + 1}</span>}
                  title={<span className={styles.nm} title={c.title}>{c.title}</span>}
                  end={
                    <>
                      {c.durationS != null && <span className={styles.d}>{length(c.durationS)}</span>}
                      <Btn variant="text" size="mini" dense label={t('setlist.earlier')} disabled={off != null || i === 0} disabledReason={off ?? t('setlist.first')} onClick={() => list.move(i, -1)}>
                        ◀
                      </Btn>
                      <Btn variant="text" size="mini" dense label={t('setlist.later')} disabled={off != null || i === items.length - 1} disabledReason={off ?? t('setlist.last')} onClick={() => list.move(i, 1)}>
                        ▶
                      </Btn>
                      <Btn variant="text" size="mini" disabled={off != null} disabledReason={off ?? ''} onClick={() => list.put(items.filter((x) => x !== c.id))}>
                        {t('setlist.takeOut')}
                      </Btn>
                    </>
                  }
                />
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
