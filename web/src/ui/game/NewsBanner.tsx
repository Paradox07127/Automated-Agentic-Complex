import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fxCalm } from '../fx/motion';
import { Icon } from '../Icon';
import { useUncovered } from '../useAttended';
import { Diamond } from './Marks';
import { Slab, unit, type Pt } from './Slab';
import { placeAt, type Box } from './WatchKey';
import styles from './NewsBanner.module.css';

/** 横幅里的一条 */
export interface NewsItem {
  /** 来源里的 id；给了就按它认出翻到的那一条，文字和时间相同也不认错 */
  id?: string;
  kind: string;
  title: string;
  at: string;
  go: () => void;
}

/** 消息横幅（游戏 BannerNode） */
export interface NewsBannerProps {
  box: Box;
  items: readonly NewsItem[];
  onReadAll?: () => void;
  /** 「查看全部」 */
  onAll?: () => void;
}

/** The banner sprite's outline, traced from its alpha edge, in a unit box. */
const OUTLINE: readonly Pt[] = [[0.062, 0.029], [0.033, 0.058], [0.016, 0.099], [0.008, 0.145], [0.008, 0.860], [0.022, 0.924], [0.041, 0.959], [0.062, 0.977], [0.943, 0.983], [0.967, 0.959], [0.986, 0.913], [0.992, 0.878], [0.992, 0.140], [0.981, 0.087], [0.943, 0.029]];

/** How long each item stays, as the game's banner turns. */
const NEWS_MS = 6000;

export function NewsBanner({ box, items, onReadAll, onAll }: NewsBannerProps) {
  const { t } = useTranslation(['game', 'common']);
  const [i, setI] = useState(0);
  // Under the pointer, a press or focus it holds still on the item showing, so a click opens the item it was aimed at; leaving restarts the wait.
  const [hover, setHover] = useState(false);
  const [press, setPress] = useState(false);
  const [focus, setFocus] = useState(false);
  const held = hover || press || focus;
  const root = useRef<HTMLDivElement>(null);
  // A focused key that goes away sends no blur.
  useEffect(() => {
    if (focus && !root.current!.contains(document.activeElement)) setFocus(false);
  });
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
    const was = seen.items[((i % seen.items.length) + seen.items.length) % seen.items.length];
    const j = !was ? -1 : was.id != null ? items.findIndex((x) => x.id === was.id) : items.findIndex((x) => x.kind === was.kind && x.title === was.title && x.at === was.at);
    if (j >= 0) setI(j);
  }
  const n = Math.max(items.length, 1);
  const at0 = ((i % n) + n) % n;
  const item = items[at0];
  const uncovered = useUncovered();
  const turning = !fxCalm() && items.length > 1 && !held && uncovered;
  useEffect(() => {
    if (!turning) return;
    const next = setTimeout(() => setI(at0 + 1), NEWS_MS);
    return () => clearTimeout(next);
  }, [turning, said, at0]);
  const step = (d: 1 | -1) => setI(at0 + d);
  const unread = !onReadAll ? null : items.length > 1 ? t('news.unreadOf', { index: at0 + 1, total: items.length }) : t('common:status.unread');
  return (
    <div
      ref={root}
      className={styles.bannerNode}
      {...placeAt(box)}
      data-g="banner"
      data-stub="NewsBanner"
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onPointerDown={() => setPress(true)}
      onFocus={() => setFocus(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFocus(false)}
    >
      <Slab pts={unit(OUTLINE, box.width, box.height)} w={box.width} h={box.height} depth={7} tone="dark" skin="banner">
        <button type="button" className={styles.banner} onClick={item?.go} disabled={!item} aria-label={item ? (unread ? t('news.itemUnread', { kind: item.kind, title: item.title, at: item.at, unread }) : t('news.item', { kind: item.kind, title: item.title, at: item.at })) : t('news.empty')}>
          {item ? (
            <span className={styles.bannerIn} aria-hidden="true">
              <span className={styles.news}>
                {unread && <Diamond size={8} />}
                <b>{item.kind}</b>
                <span className="num">{item.at}</span>
                {unread && <span className={styles.count}>{unread}</span>}
                {onReadAll && <span className={styles.room} data-text={t('news.readAll')} />}
              </span>
              <span className={styles.newsTitle}>{item.title}</span>
            </span>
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
        {onAll && (
          <button type="button" className={styles.all} onClick={onAll}>
            {t('news.all')}
          </button>
        )}
        {items.length > 1 && (
          <span className={styles.pages}>
            <button type="button" className={styles.turn} aria-label={t('news.prev')} onClick={() => step(-1)}>
              <Icon name="chev" size={12} />
            </button>
            <span className={styles.dots}>
              {items.map((_, j) => (
                <i key={j} data-on={j === at0 || undefined} />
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
