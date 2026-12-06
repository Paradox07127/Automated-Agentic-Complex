import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { animate, fxCalm, playOnce } from '../fx/motion';
import { Icon, type IconName } from '../Icon';
import { useControlled } from '../useControlled';
import { MicroLabel } from './Marks';
import styles from './GameTabs.module.css';

export interface GameTab {
  id: string;
  label: string;
  icon: IconName;
  /** 右上角的微型英文 */
  micro?: string;
  /** 标签后的数字角标 */
  count?: number;
  /** 有没保存或不是默认的改动：标签后一个橙点 */
  changed?: boolean;
}

/** 页面页签条（游戏 CharInfo 档案页）：每格「图标 │ 标签」，页签按内容宽铺满整条、字不压缩；未选浅灰半透明加细斜纹，选中深灰、竖分隔变黄；条下白线右端一段黄。放不下的页签收进右端「+N」菜单。←→ Home End 切换。 */
export interface GameTabsProps {
  tabs: GameTab[];
  /** 当前页签 id */
  value: string;
  /** 读屏名称 */
  label: string;
  /** 白线右端上方的微型英文 */
  tail?: string;
  /** 切换 */
  onChange?: (id: string) => void;
}

const STEP: Record<string, (i: number, n: number) => number> = {
  ArrowRight: (i) => i + 1,
  ArrowLeft: (i) => i - 1,
  Home: () => 0,
  End: (_, n) => n - 1,
};

// btnprofiletab_open / _close: the dark plate grows rightwards from 143 px short of the cell.
const SHUT = 'inset(-6px 143px -6px -6px)';
const FULL = 'inset(-6px)';
const EXIT = 'cubic-bezier(1, 0, 0.667, 1)';
const FADE = 'cubic-bezier(0.333, 0, 0.667, 1)';

function openTab(tab: Element | null | undefined) {
  const plate = tab?.querySelector('[data-g="slc"]');
  if (plate) {
    playOnce(plate, [{ clipPath: SHUT, easing: EXIT }, { clipPath: FULL }], { duration: 200 });
    playOnce(plate, [{ opacity: 0, easing: FADE }, { opacity: 1 }], { duration: 100 });
  }
  for (const el of tab?.querySelectorAll('[data-g="slcIcon"], [data-g="slcName"], [data-g="slcDiv"]') ?? []) playOnce(el, [{ opacity: 0, easing: FADE }, { opacity: 1 }], { duration: 167 });
}

/** The left tab's plate shrinks back over its content and fades out at the end; null when calm. */
function closeTab(plate: Element): Animation | null {
  if (fxCalm()) return null;
  animate(plate, [{ opacity: 1 }, { opacity: 1, offset: 0.8, easing: FADE }, { opacity: 0 }], { duration: 167, fill: 'forwards' });
  return animate(plate, [{ clipPath: FULL, easing: EXIT }, { clipPath: SHUT }], { duration: 167, fill: 'forwards' });
}

/** Which tabs stay in the bar: in order while they fit, the current one always; the rest go to the 「+N」 menu. */
export function fitTabs(widths: number[], avail: number, gap: number, more: number, sel: number): boolean[] {
  const all = widths.reduce((a, w) => a + w, 0) + gap * Math.max(0, widths.length - 1);
  if (all <= avail) return widths.map(() => true);
  const room = avail - more - gap;
  const keep = widths.map((_, i) => i === sel);
  let used = sel >= 0 ? (widths[sel] ?? 0) : -gap;
  for (let i = 0; i < widths.length; i += 1) {
    if (i === sel) continue;
    const w = widths[i] ?? 0;
    if (used + gap + w > room) break;
    keep[i] = true;
    used += gap + w;
  }
  return keep;
}

export function GameTabs({ tabs, value, label, tail, onChange }: GameTabsProps) {
  const [current, setCurrent] = useControlled(value, onChange);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const head = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const moreKey = useRef<HTMLButtonElement>(null);
  const moreBox = useRef<HTMLDivElement>(null);
  const id = useId();
  const sel = tabs.findIndex((t) => t.id === current);

  // Which tabs the bar holds; null while every tab fits at its own width.
  const [keep, setKeep] = useState<boolean[] | null>(null);
  const [menu, setMenu] = useState(false);
  const shape = tabs.map((t) => `${t.id}:${t.label}:${t.count ?? ''}:${t.changed ? 1 : 0}`).join('|');
  useLayoutEffect(() => {
    const row = head.current;
    const list = bar.current;
    if (!row || !list) return;
    const fit = () => {
      // Every tab and the 「+N」 key at their content width, read in one forced layout before paint.
      row.dataset.measure = '';
      const widths = [...list.children].map((c) => c.getBoundingClientRect().width);
      const more = moreKey.current?.getBoundingClientRect().width ?? 0;
      delete row.dataset.measure;
      const gap = parseFloat(getComputedStyle(list).columnGap) || 0;
      const next = fitTabs(widths, row.clientWidth, gap, more, sel);
      const all = next.every(Boolean);
      setKeep((k) => (all ? null : k && k.length === next.length && k.every((x, i) => x === next[i]) ? k : next));
    };
    fit();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    ro?.observe(row);
    return () => ro?.disconnect();
  }, [shape, sel]);
  const shown = (i: number) => keep == null || keep[i] === true;
  const away = tabs.filter((_, i) => !shown(i));
  const vis = tabs.map((_, i) => i).filter(shown);
  const index = sel >= 0 && shown(sel) ? sel : (vis[0] ?? 0);

  useEffect(() => {
    if (!menu) return;
    const out = (e: MouseEvent) => !moreBox.current?.contains(e.target as Node) && setMenu(false);
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Closes the menu only: the top bar's Esc, which goes home, skips a handled key.
      e.preventDefault();
      setMenu(false);
      moreKey.current?.focus();
    };
    document.addEventListener('mousedown', out);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', out);
      document.removeEventListener('keydown', esc);
    };
  }, [menu]);

  // The tab picked opens its plate; the one left keeps a plate until its close run ends.
  const [shownId, setShownId] = useState(current);
  const [leaving, setLeaving] = useState<string | null>(null);
  if (shownId !== current) {
    setShownId(current);
    setLeaving(shownId);
  }
  const prev = useRef(current);
  useLayoutEffect(() => {
    if (prev.current === current) return;
    prev.current = current;
    openTab(bar.current?.querySelector(`[data-tab="${current}"]`));
  }, [current]);
  useLayoutEffect(() => {
    if (leaving === null) return;
    const plate = bar.current?.querySelector('[data-leaving]');
    const run = plate ? closeTab(plate) : null;
    if (!run) {
      setLeaving(null);
      return;
    }
    run.finished.then(
      () => setLeaving(null),
      () => undefined,
    );
    return () => plate?.getAnimations?.().forEach((a) => a.cancel());
  }, [leaving]);

  // Steps through the tabs in the bar; the menu holds the rest.
  const go = (p: number, focus: boolean) => {
    const n = vis.length;
    const j = vis[(p + n) % n];
    const t = j == null ? undefined : tabs[j];
    if (!t || j == null) return;
    if (t.id !== current) setCurrent(t.id);
    if (focus) refs.current[j]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = STEP[e.key];
    if (!step || vis.length === 0) return;
    e.preventDefault();
    go(step(Math.max(0, vis.indexOf(index)), vis.length), true);
  };

  return (
    <div className={styles.root} data-stub="GameTabs">
      <div ref={head} className={styles.head}>
        <div ref={bar} role="tablist" aria-label={label} className={styles.bar} onKeyDown={onKeyDown}>
          {tabs.map((t, i) => {
            const on = i === sel;
            return (
              <button
                key={t.id}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                type="button"
                role="tab"
                className={styles.tab}
                aria-selected={on}
                aria-describedby={t.changed ? `${id}-chg` : undefined}
                tabIndex={i === index ? 0 : -1}
                hidden={!shown(i)}
                data-tab={t.id}
                onClick={() => t.id !== current && setCurrent(t.id)}
              >
                {(on || t.id === leaving) && (
                  <span className={styles.plate} data-g={on ? 'slc' : undefined} data-leaving={on ? undefined : ''} aria-hidden="true" />
                )}
                <span className={styles.ic} data-g={on ? 'slcIcon' : undefined}>
                  <Icon name={t.icon} size={20} />
                </span>
                <i className={styles.div} data-g={on ? 'slcDiv' : undefined} aria-hidden="true" />
                <span className={styles.name} data-g={on ? 'slcName' : undefined}>
                  {t.label}
                </span>
                {t.count != null && (
                  <span className={styles.n} aria-hidden="true">
                    {t.count}
                  </span>
                )}
                {t.changed && <i className={styles.dot} aria-hidden="true" />}
                {t.micro && (
                  <span className={styles.micro}>
                    <MicroLabel>{t.micro}</MicroLabel>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {/* Drawn while every tab fits too, hidden, so its width is known before a tab leaves the bar. */}
        <div ref={moreBox} className={styles.moreBox} hidden={away.length === 0}>
          <button ref={moreKey} type="button" className={styles.more} aria-label={`另外 ${away.length} 个页签`} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
            +{Math.max(1, away.length)}
            <Icon name="chevd" size={14} />
          </button>
          {menu && away.length > 0 && (
            <div className={styles.menu} role="menu" aria-label={label}>
              {away.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="menuitem"
                  className={styles.item}
                  onClick={() => {
                    setMenu(false);
                    setCurrent(t.id);
                  }}
                >
                  <Icon name={t.icon} size={16} />
                  {t.label}
                  {t.changed && <i className={styles.dot} aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className={styles.line} aria-hidden="true" />
      {tail && (
        <span className={styles.tail}>
          <MicroLabel>{tail}</MicroLabel>
        </span>
      )}
      {tabs.some((t) => t.changed) && (
        <span id={`${id}-chg`} hidden>
          有改动
        </span>
      )}
    </div>
  );
}

const LOOK: GameTab[] = [
  { id: 'look', label: '外观', icon: 'look', micro: 'OUTFIT' },
  { id: 'show', label: '显示', icon: 'eye', micro: 'LAYERS' },
  { id: 'mod', label: '模组设置', icon: 'tune', micro: 'MOD CFG', count: 9 },
  { id: 'import', label: '导入', icon: 'plus', micro: 'IMPORT' },
];

export const GameTabsDemos: Array<{ name: string; props: GameTabsProps }> = [
  { name: 'look', props: { label: '外观页签', value: 'mod', tabs: LOOK, tail: 'Agentic Complex / Appearance' } },
  {
    name: 'motion-changed',
    props: {
      label: '动作页签',
      value: 'motions',
      tail: 'Agentic Complex / Motion',
      tabs: [
        { id: 'motions', label: '动作表', icon: 'play', micro: 'MOTIONS' },
        { id: 'chain', label: '编排', icon: 'hub', micro: 'CHAIN', changed: true },
        { id: 'import', label: '导入', icon: 'plus', micro: 'IMPORT' },
      ],
    },
  },
];
