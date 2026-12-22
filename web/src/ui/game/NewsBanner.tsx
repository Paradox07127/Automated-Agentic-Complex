import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { LIFELONG } from '../../shell/prefetch';
import { animate, fxCalm } from '../fx/motion';
import { Icon } from '../Icon';
import { Diamond } from './Marks';
import { Slab, unit, type Pt } from './Slab';
import { placeAt, type Box } from './WatchKey';
import styles from './NewsBanner.module.css';

/** 横幅里的一条。 */
export interface NewsItem {
  /** 来源里的 id；给了就按它认出翻到的那一条，文字和时间相同也不认错 */
  id?: string;
  /** 种类：提醒、交付、消息 */
  kind: string;
  title: string;
  /** 时间，照来源页的写法 */
  at: string;
  go: () => void;
}

/** 消息横幅（游戏 BannerNode）：深色卡、左缘黄光（有游戏贴图时是主菜单横幅的黄框底），种类黄块和时间在上、标题在下，一次一条，6 秒自动翻，两侧箭头和页点手动翻。给了 `count` 是未读消息：写「第几 / 共几 未读」，右上「全部已读」。 */
export interface NewsBannerProps {
  /** 在舞台上的位置和大小 */
  box: Box;
  items: readonly NewsItem[];
  /** 不自动翻（截图）；减少动效时也不自动翻 */
  still?: boolean;
  /** 未读总数 */
  count?: number;
  /** 全部标为已读 */
  onReadAll?: () => void;
}

/** The banner sprite's outline, traced from its alpha edge, in a unit box. */
const OUTLINE: readonly Pt[] = [[0.062, 0.029], [0.033, 0.058], [0.016, 0.099], [0.008, 0.145], [0.008, 0.860], [0.022, 0.924], [0.041, 0.959], [0.062, 0.977], [0.943, 0.983], [0.967, 0.959], [0.986, 0.913], [0.992, 0.878], [0.992, 0.140], [0.981, 0.087], [0.943, 0.029]];

/** How long each item stays, as the game's banner turns. */
const NEWS_MS = 6000;

/** Item `j` of `n` shows for its own share of the turn and is clear for the rest, with no fade either way. */
const shownAt = (j: number, n: number): Keyframe[] => [
  { opacity: 0, offset: 0 },
  { opacity: 0, offset: j / n },
  { opacity: 1, offset: j / n },
  { opacity: 1, offset: (j + 1) / n },
  { opacity: 0, offset: (j + 1) / n },
  { opacity: 0, offset: 1 },
];

export function NewsBanner({ box, items, still = false, count, onReadAll }: NewsBannerProps) {
  const { t } = useTranslation(['game', 'common']);
  // The item shown while the banner does not turn; while it turns, the one it was started on.
  const [i, setI] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  // The turn: an animation per item and per row of page dots, all on one clock, so the page itself never changes.
  const turn = useRef<Animation[]>([]);
  /** The item showing now, counted on from `v` as `i` is. */
  const showing = (v: number) => {
    const at = turn.current[0]?.currentTime;
    return at == null ? v : Math.floor(Number(at) / NEWS_MS);
  };
  // Under the pointer, a press or focus it holds still on the item showing, so a click opens the item it was aimed at; leaving restarts the wait.
  const [hover, setHover] = useState(false);
  const [press, setPress] = useState(false);
  const [focus, setFocus] = useState(false);
  const held = hover || press || focus;
  const hold = (on: (v: boolean) => void) => {
    setI(showing);
    on(true);
  };
  useEffect(() => {
    if (!press) return;
    const up = () => setPress(false);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [press]);
  // A new item arrives in front and moves the rest down: the one shown stays, so a click still opens the item aimed at.
  // Callers pass a fresh array on each render; only a change in what the items say moves or restarts the turn.
  const said = JSON.stringify(items.map((x) => [x.id, x.kind, x.title, x.at]));
  const [seen, setSeen] = useState({ items, said });
  if (said !== seen.said) {
    setSeen({ items, said });
    const v = showing(i);
    const was = seen.items[((v % seen.items.length) + seen.items.length) % seen.items.length];
    const j = !was ? -1 : was.id != null ? items.findIndex((x) => x.id === was.id) : items.findIndex((x) => x.kind === was.kind && x.title === was.title && x.at === was.at);
    if (j >= 0) setI(j);
  }
  const n = Math.max(items.length, 1);
  const at0 = ((i % n) + n) % n;
  const item = items[at0];
  const turning = !still && !fxCalm() && items.length > 1 && !held;
  useLayoutEffect(() => {
    if (!turning || !root.current) return;
    const run = [...root.current.querySelectorAll<HTMLElement>('[data-page]')].flatMap(
      (el) => animate(el, shownAt(Number(el.dataset.page), items.length), { id: LIFELONG, duration: items.length * NEWS_MS, iterations: Infinity }) ?? [],
    );
    for (const a of run) a.currentTime = at0 * NEWS_MS;
    turn.current = run;
    return () => {
      for (const a of run) a.cancel();
      turn.current = [];
    };
  }, [turning, said, items.length, at0]);
  const step = (d: 1 | -1) => setI((v) => showing(v) + d);
  const unreadAt = (j: number) => (count == null ? null : count > 1 ? t('news.unreadOf', { index: j + 1, total: count }) : t('common:status.unread'));
  const unread = unreadAt(at0);
  return (
    <div
      ref={root}
      className={styles.bannerNode}
      {...placeAt(box)}
      data-g="banner"
      data-stub="NewsBanner"
      onPointerEnter={() => hold(setHover)}
      onPointerLeave={() => setHover(false)}
      onPointerDown={() => hold(setPress)}
      onFocus={() => hold(setFocus)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFocus(false)}
    >
      <Slab pts={unit(OUTLINE, box.width, box.height)} w={box.width} h={box.height} depth={7} tone="dark" accent skin="banner">
        <button type="button" className={styles.banner} onClick={item?.go} disabled={!item} aria-label={item ? (unread ? t('news.itemUnread', { kind: item.kind, title: item.title, at: item.at, unread }) : t('news.item', { kind: item.kind, title: item.title, at: item.at })) : t('news.empty')}>
          {items.length ? (
            items.map((x, j) => (
              <span key={j} className={styles.bannerIn} data-page={j} data-off={j !== at0 || undefined} aria-hidden="true">
                <span className={styles.news}>
                  {unreadAt(j) && <Diamond size={8} />}
                  <b>{x.kind}</b>
                  <span className="num">{x.at}</span>
                  {unreadAt(j) && <span className={styles.count}>{unreadAt(j)}</span>}
                </span>
                <span className={styles.newsTitle}>{x.title}</span>
              </span>
            ))
          ) : (
            <span className={styles.bannerIn} aria-hidden="true">
              <span className={styles.newsCalm}>{t('news.empty')}</span>
            </span>
          )}
        </button>
        {onReadAll && item && (
          <button type="button" className={styles.readAll} onClick={onReadAll}>
            <Icon name="check" size={14} />
            {t('news.readAll')}
          </button>
        )}
        {items.length > 1 && (
          <span className={styles.pages}>
            <button type="button" className={styles.turn} aria-label={t('news.prev')} onClick={() => step(-1)}>
              <Icon name="chev" size={12} />
            </button>
            <span className={styles.dots}>
              {items.map((_, k) => (
                <span key={k} data-page={k} data-off={k !== at0 || undefined}>
                  {items.map((x, j) => (
                    <i key={`${x.kind}-${j}`} data-on={j === k || undefined} />
                  ))}
                </span>
              ))}
            </span>
            <button type="button" className={styles.turn} aria-label={t('news.next')} onClick={() => step(1)}>
              <Icon name="chev" size={12} />
            </button>
          </span>
        )}
      </Slab>
    </div>
  );
}
