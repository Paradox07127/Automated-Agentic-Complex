import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import { Icon, type IconName } from './Icon';
import { Kbd } from './Kbd';
import { pageKeysOff } from './overlay';
import { playClip } from './ToggleClip';
import { useControlled } from './useControlled';
import styles from './Tabs.module.css';
import stepStyles from './TabsSteps.module.css';

/**
 * 页内二级页签：未选灰字，选中项是白色点纹板加两侧光晕、深色字；计数写成「待处理 [3]」；Q / E 键帽常显在页签条两端，←→ Home End 切换。
 * 给了 icon 的页签和 steps 变体都是顶栏的图标格：格 50 高，选中黄块 76×56 下垂 6 px。
 */
export interface TabsProps {
  /** 页签；计数读不到时给 'error'，写成警告色的「读不到」；给了 icon 的页签图标在上、名字写在图标下 */
  tabs: Array<{
    id: string;
    label: string;
    count?: number | 'error';
    icon?: IconName;
    /** 图标页签右上的红点和它的原因（缺权限、未就绪）；悬停图标或名字时提示原因 */
    mark?: string | undefined;
    /** 功能关着：图标换成小挂锁、名字转灰，照样能选；字是悬停提示和读屏说明 */
    dormant?: string | undefined;
    /** 图标页签右下的草稿方块 */
    draft?: boolean;
    /** 这一格开始新的一组：前面留宽间隔，画一条更长更实的分隔线 */
    gap?: boolean;
    /** steps 变体：右上菱形，完成 / 未到 / 要处理 / 跳过 */
    step?: TabStep;
    /** 读屏名称，默认 label */
    ariaLabel?: string;
    /** 页面导览指向这一格时的锚点（data-guide） */
    guide?: string | undefined;
  }>;
  /** steps：步骤格（首次设置） */
  variant?: 'steps';

  /** 当前页签 id */
  value: string;
  /** 读屏名称 */
  label?: string;
  /** 显示并响应 Q/E 键帽，默认 true */
  keys?: boolean;
  /** Q / E 到两端时绕回另一端，默认 true；false 时停在两端 */
  loop?: boolean;
  /** 切换 */
  onChange?: (id: string) => void;
}

export type TabStep = 'done' | 'todo' | 'mark' | 'skip';

/** tabSelectOut: the tab just left folds its plate for this long. */
const LEAVE_MS = 333;

export function Tabs({ tabs, value, label, keys = true, loop = true, variant, onChange }: TabsProps) {
  const { t: tr } = useTranslation('ui');
  const [current, setCurrent] = useControlled(value, onChange);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const sel = tabs.findIndex((t) => t.id === current);
  const index = Math.max(0, sel);
  const root = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(current);
  const [leaving, setLeaving] = useState<string | null>(null);
  if (shown !== current) {
    setShown(current);
    setLeaving(shown);
  }
  useEffect(() => {
    if (leaving === null) return;
    const t = setTimeout(() => setLeaving(null), LEAVE_MS);
    return () => clearTimeout(t);
  }, [leaving]);

  // Icon cells: tabSelectOut on the cell left, tabSelectIn on the cell picked.
  const prev = useRef(current);
  useLayoutEffect(() => {
    const old = prev.current;
    if (old === current) return;
    prev.current = current;
    const cell = (id: string) => root.current?.querySelector(`[data-icon][data-tab="${id}"]`);
    playClip(gameClips.tabSelectOut, cell(old));
    playClip(gameClips.tabSelectIn, cell(current));
    // Q / E (here, the command bar or a page) pick without focusing; focus left on a tab moves with the pick so it never rings a tab that is not selected.
    if (root.current?.contains(document.activeElement)) root.current.querySelector<HTMLElement>(`[data-tab="${current}"]`)?.focus();
  }, [current]);

  const go = (i: number, focus: boolean) => {
    const n = tabs.length;
    if (n === 0) return;
    const j = (i + n) % n;
    const t = tabs[j];
    if (!t) return;
    setCurrent(t.id);
    if (focus) refs.current[j]?.focus();
  };

  // Q / E switch tabs from anywhere on the page, except while typing or while an overlay is open.
  const latest = useRef({ index, go, loop, n: tabs.length });
  latest.current = { index, go, loop, n: tabs.length };
  useEffect(() => {
    if (!keys) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if (k !== 'q' && k !== 'e') return;
      if (pageKeysOff(e)) return;
      e.preventDefault();
      const { index: at, go: to, loop: wrap, n } = latest.current;
      const next = at + (k === 'q' ? -1 : 1);
      if (!wrap && (next < 0 || next >= n)) return;
      to(next, false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 };
    if (!(e.key in step)) return;
    e.preventDefault();
    go(step[e.key] ?? index, true);
  };

  return (
    <div ref={root} role="tablist" className={variant === 'steps' ? `${styles.tabs} ${stepStyles.steps}` : styles.tabs} data-stub="Tabs" data-variant={variant} aria-label={label} onKeyDown={onKeyDown}>
      {keys && (
        <span className={styles.key} aria-hidden="true">
          <Kbd size="lg">Q</Kbd>
        </span>
      )}
      {tabs.map((t, i) => {
        // The tab's own title stays the bare name: the command bar writes it after the page's name.
        const cell = t.icon != null || variant != null;
        const why = cell && t.mark ? tr('tabs.markTitle', { label: t.label, mark: t.mark }) : undefined;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            className={styles.tab}
            aria-selected={i === sel}
            aria-label={t.ariaLabel}
            aria-description={t.dormant}
            tabIndex={i === index ? 0 : -1}
            data-leaving={(i !== index && t.id === leaving) || undefined}
            data-icon={cell ? '' : undefined}
            data-tab={t.id}
            data-gap={t.gap || undefined}
            data-guide={t.guide}
            data-dormant={t.dormant ? '' : undefined}
            title={t.dormant ?? (cell ? t.label : undefined)}
            onClick={() => go(i, false)}
          >
            {cell && (
              <>
                <span className={styles.slc} data-g={i === sel ? 'slc' : 'flash'} aria-hidden="true" />
                <span className={styles.ic} data-g={i === sel ? 'slcIcon' : 'icon'} title={why}>
                  {t.icon && (t.dormant ? <Icon name="lock" size={14} /> : <Icon name={t.icon} size={20} />)}
                </span>
              </>
            )}
            {variant === 'steps' && t.step && <span className={styles.step} data-step={t.step} role="img" aria-label={tr(`tabs.step.${t.step}`)} />}
            <span className={styles.name} title={why}>
              {t.label}
              {t.count === 'error' ? (
                <span className={styles.count} data-error="">
                  {tr('tabs.countError')}
                </span>
              ) : (
                t.count != null && (
                  <span className={styles.count}>
                    <span aria-hidden="true">[</span>
                    {t.count}
                    <span aria-hidden="true">]</span>
                  </span>
                )
              )}
            </span>
            {cell && t.draft && <span className={styles.draft}>{tr('tabs.draft')}</span>}
            {cell && t.mark && <span className={styles.mark} title={t.mark} role="img" aria-label={t.mark} />}
          </button>
        );
      })}
      {keys && (
        <span className={styles.key} aria-hidden="true">
          <Kbd size="lg">E</Kbd>
        </span>
      )}
    </div>
  );
}
