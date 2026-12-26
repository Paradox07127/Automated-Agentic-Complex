import { useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry } from '../../bridge';
import { Btn, ReadIssue, SecHead } from '../../ui';
import { DarkRow } from '../../ui/game';
import { PlayBar } from '../../features/character/PlayBar';
import { length } from './Library';
import type { Setlist as SetlistState } from './useSetlist';
import { useRowWindow } from './useRowWindow';
import styles from './Setlist.module.css';

interface SetlistProps {
  who: string;
  cards: MmdEntry[];
  list: SetlistState;
  /** Why the list cannot change or play now; null when it can. */
  blocked: string | null;
}

export function Setlist({ who, cards, list, blocked: off }: SetlistProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const track = useRef<HTMLOListElement>(null);
  const [focus, setFocus] = useState('');
  const [drag, setDrag] = useState('');
  const { items, now } = list;
  const from = items.indexOf(drag);
  const draw = useRowWindow(track, items.length, items.indexOf(focus), from);
  const playOff = off ?? (items.length === 0 ? t('setlist.addFirst') : null);
  const total = cards.reduce((s, c) => s + c.durationS, 0);
  const drop = (to: number) => {
    setDrag('');
    if (from < 0 || from === to || off != null) return;
    const next = [...items];
    next.splice(from, 1);
    next.splice(to, 0, drag);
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
        <ol ref={track} className={styles.track} data-theme="dark" aria-label={t('setlist.tracks')}>
          {draw((i) => {
            const c = cards[i]!;
            const on = now.playing && now.id === c.id;
            return (
              <li
                key={c.id}
                className={styles.card}
                data-row=""
                data-playlist-row={c.id}
                aria-posinset={i + 1}
                aria-setsize={items.length}
                aria-current={on || undefined}
                data-drag={from === i || undefined}
                tabIndex={0}
                onFocus={() => setFocus(c.id)}
                draggable={off == null}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  setDrag(c.id);
                }}
                onDragOver={(e) => from >= 0 && e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(i);
                }}
                onDragEnd={() => setDrag('')}
                onKeyDown={onKey(i)}
              >
                <DarkRow
                  compact
                  selected={on}
                  lead={<span className={styles.no}>{i + 1}</span>}
                  title={<span className={styles.nm} title={c.title}>{c.title}</span>}
                  end={
                    <>
                      <span className={styles.d}>{length(c.durationS)}</span>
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
