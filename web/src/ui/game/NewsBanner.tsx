import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { fxCalm } from '../fx/motion';
import { Icon } from '../Icon';
import { Diamond } from './Marks';
import { Slab, unit, type Pt } from './Slab';
import { placeAt, type Box } from './WatchKey';
import styles from './NewsBanner.module.css';

/** 横幅里的一条。 */
export interface NewsItem {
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

export function NewsBanner({ box, items, still = false, count, onReadAll }: NewsBannerProps) {
  const { t } = useTranslation(['game', 'common']);
  const [i, setI] = useState(0);
  // Turning by hand restarts the wait, so the item just picked stays its full time.
  const [turned, setTurned] = useState(0);
  // Under the pointer, a press or focus it holds still, so a click opens the item it was aimed at; leaving restarts the wait.
  const [hover, setHover] = useState(false);
  const [press, setPress] = useState(false);
  const [focus, setFocus] = useState(false);
  const held = hover || press || focus;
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
  // A hidden page does not turn the banner.
  const [shown, setShown] = useState(() => !document.hidden);
  useEffect(() => {
    const follow = () => setShown(!document.hidden);
    document.addEventListener('visibilitychange', follow);
    return () => document.removeEventListener('visibilitychange', follow);
  }, []);
  useEffect(() => {
    if (still || fxCalm() || held || !shown || items.length < 2) return;
    const t = window.setInterval(() => setI((v) => v + 1), NEWS_MS);
    return () => window.clearInterval(t);
  }, [still, held, shown, items.length, turned]);
  // A new item arrives in front and moves the rest down: the one shown stays, so a click still opens the item aimed at.
  const [seen, setSeen] = useState(items);
  if (items !== seen) {
    setSeen(items);
    const was = seen[((i % seen.length) + seen.length) % seen.length];
    const j = was ? items.findIndex((x) => x.kind === was.kind && x.title === was.title && x.at === was.at) : -1;
    if (j >= 0) setI(j);
  }
  const n = Math.max(items.length, 1);
  const at0 = ((i % n) + n) % n;
  const item = items[at0];
  const step = (d: 1 | -1) => {
    setI((v) => v + d);
    setTurned((v) => v + 1);
  };
  const unread = count == null ? null : count > 1 ? t('news.unreadOf', { index: at0 + 1, total: count }) : t('common:status.unread');
  return (
    <div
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
      <Slab pts={unit(OUTLINE, box.width, box.height)} w={box.width} h={box.height} depth={7} tone="dark" accent skin="banner">
        <button type="button" className={styles.banner} onClick={item?.go} disabled={!item} aria-label={item ? (unread ? t('news.itemUnread', { kind: item.kind, title: item.title, at: item.at, unread }) : t('news.item', { kind: item.kind, title: item.title, at: item.at })) : t('news.empty')}>
          <span className={styles.bannerIn} aria-hidden="true">
            {item ? (
              <>
                <span className={styles.news}>
                  {unread && <Diamond size={8} />}
                  <b>{item.kind}</b>
                  <span className="num">{item.at}</span>
                  {unread && <span className={styles.count}>{unread}</span>}
                </span>
                <span className={styles.newsTitle}>{item.title}</span>
              </>
            ) : (
              <span className={styles.newsCalm}>{t('news.empty')}</span>
            )}
          </span>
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
            {items.map((x, j) => (
              <i key={`${x.kind}-${j}`} data-on={j === at0 || undefined} />
            ))}
            <button type="button" className={styles.turn} aria-label={t('news.next')} onClick={() => step(1)}>
              <Icon name="chev" size={12} />
            </button>
          </span>
        )}
      </Slab>
    </div>
  );
}
