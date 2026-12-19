import { useRef, useState, type KeyboardEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { MotionPlaylist } from '../../bridge';
import { gameClips } from '../../design/gameClips.generated';
import { Btn, SecHead } from '../../ui';
import { useGameClip } from '../../ui/fx';
import { DarkRow, GameSeg } from '../../ui/game';
import { length, ReadError } from './Library';
import type { Setlist as SetlistState } from './useSetlist';
import styles from './Setlist.module.css';

const LOOPS = [
  { value: 'off', key: 'setlist.noLoop' },
  { value: 'one', key: 'setlist.one' },
  { value: 'all', key: 'setlist.all' },
] as const;
const SPEEDS = [
  { value: '0.5', label: '0.5×' },
  { value: '1', label: '1×' },
  { value: '2', label: '2×' },
];

export interface SetlistCard {
  id: string;
  title: string;
  durationS: number | null;
}

export interface SetlistProps {
  /** Her name: the list is hers. */
  who: string;
  /** The list's dances in order. */
  cards: SetlistCard[];
  list: SetlistState;
  /** Why the list cannot change or play now; null when it can. */
  blocked: string | null;
}

const two = (n: number) => String(n).padStart(2, '0');

/** The playing card's frame and line breathe (snsCellSelectLoop). */
function Playing() {
  const ref = useRef<HTMLSpanElement>(null);
  useGameClip(gameClips.snsCellSelectLoop, ref, { autoplay: true });
  return (
    <span ref={ref} className={styles.eq} aria-hidden="true">
      <i data-g="selLine" />
      <i data-g="selLine" />
      <i data-g="selLine" />
      <i data-g="selLine" />
    </span>
  );
}

/** 演出列表：舞蹈库下面角色的一节。标题带项数和总长；循环、速度两个分段和「连播 / 停止」一个白键在一行；下面是排好的曲目行，拖动或 ◀ ▶ 排序、移出，桌面正在播的一项序号格变黄。 */
export function Setlist({ who, cards, list, blocked }: SetlistProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [drag, setDrag] = useState<number | null>(null);
  const off = blocked;
  const { items, now } = list;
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
      <SecHead
        title={t('setlist.titleOf', { name: who })}
        count={t('setlist.sum', { n: items.length, total: total.toFixed(1) })}
        right={
          now.playing &&
          now.index != null && (
            <span className={styles.now} role="status">
              <Trans t={t} i18nKey="setlist.playing" values={{ n: now.index + 1 }} components={{ num: <span className="num" /> }} />
            </span>
          )
        }
      />
      <div className={styles.ctl}>
        <span className={styles.lab}>{t('setlist.loop')}</span>
        <GameSeg size="row" label={t('setlist.loop')} options={LOOPS.map((o) => ({ value: o.value, label: t(o.key), disabled: off != null, ...(off ? { title: off } : {}) }))} value={list.loop} onChange={(v) => list.setLoop(v as MotionPlaylist['loop'])} />
        <span className={styles.lab}>{t('setlist.speed')}</span>
        <GameSeg size="row" label={t('setlist.speedLabel')} options={SPEEDS.map((o) => ({ ...o, disabled: off != null, ...(off ? { title: off } : {}) }))} value={String(list.speed)} onChange={(v) => list.setSpeed(Number(v) as MotionPlaylist['speed'])} />
        <span className={styles.key}>
          <Btn size="sm" icon={now.playing ? 'stop' : 'play'} disabled={off != null || (!now.playing && items.length === 0)} disabledReason={off ?? t('setlist.addFirst')} onClick={list.toggle}>
            {now.playing ? t('common:actions.stop') : t('setlist.playAll')}
          </Btn>
        </span>
      </div>
      {list.readError != null ? (
        <ReadError message={list.readError} onRetry={list.retry} />
      ) : cards.length === 0 ? (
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
                  lead={<span className={styles.no}>{two(i + 1)}</span>}
                  title={<span className={styles.nm} title={c.title}>{c.title}</span>}
                  end={
                    <>
                      {on && <Playing />}
                      {c.durationS != null && <span className={styles.d}>{length(c.durationS)}</span>}
                      <span className={styles.mv}>
                        <Btn variant="text" size="sm" dense label={t('setlist.earlier')} disabled={off != null || i === 0} disabledReason={off ?? t('setlist.first')} onClick={() => list.move(i, -1)}>
                          ◀
                        </Btn>
                        <Btn variant="text" size="sm" dense label={t('setlist.later')} disabled={off != null || i === items.length - 1} disabledReason={off ?? t('setlist.last')} onClick={() => list.move(i, 1)}>
                          ▶
                        </Btn>
                        <Btn variant="text" size="sm" dense disabled={off != null} disabledReason={off ?? ''} onClick={() => list.put(items.filter((x) => x !== c.id))}>
                          {t('setlist.takeOut')}
                        </Btn>
                      </span>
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
