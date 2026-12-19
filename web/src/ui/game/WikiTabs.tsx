import { useRef, type KeyboardEvent } from 'react';
import { Icon, type IconName } from '../Icon';
import { Diamond } from './Marks';
import styles from './WikiTabs.module.css';

/** The game sprite each tab can show, and the line icon drawn in its place without the sprites. */
const PLAIN = { narrate: 'file', backpack: 'folder', date: 'history', hub: 'hub' } as const satisfies Record<string, IconName>;

export interface WikiTab {
  id: string;
  label: string;
  /** narrate 文档、backpack 背包、date 日历、hub 管线 */
  sprite: keyof typeof PLAIN;
  /** 上缘一枚橙色菱形；文字是它的原因 */
  mark?: string | undefined;
  /** 它要的插件关着：图标换成挂锁，文字说为什么；仍可选 */
  dormant?: string | undefined;
  guide?: string | undefined;
}

/** 百科图标页签（纸面上）：26 高，选中的一格是深色块带名字，其余只有 18 px 图标。顶栏的 Q / E 和路径条经 `data-page-tabs` 读它。 */
export interface WikiTabsProps {
  tabs: WikiTab[];
  value: string;
  /** 读屏名称 */
  label: string;
  onChange: (id: string) => void;
}

export function WikiTabs({ tabs, value, label, onChange }: WikiTabsProps) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const at = Math.max(0, tabs.findIndex((t) => t.id === value));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, number> = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 };
    const to = step[e.key];
    if (to == null) return;
    e.preventDefault();
    const j = (to + tabs.length) % tabs.length;
    const t = tabs[j];
    if (!t) return;
    onChange(t.id);
    refs.current[j]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className={styles.tabs} data-stub="WikiTabs" data-page-tabs="" onKeyDown={onKeyDown}>
      {tabs.map((t, i) => {
        const on = i === at;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            aria-selected={on}
            aria-label={t.label}
            aria-description={t.dormant ?? t.mark}
            tabIndex={on ? 0 : -1}
            title={t.dormant ?? t.label}
            data-tab={t.id}
            data-guide={t.guide}
            data-dormant={t.dormant ? '' : undefined}
            onClick={() => onChange(t.id)}
          >
            <span className={styles.ic} data-sprite={t.dormant ? undefined : t.sprite} aria-hidden="true">
              <Icon name={t.dormant ? 'lock' : PLAIN[t.sprite]} size={16} />
            </span>
            {on && <span>{t.label}</span>}
            {t.mark && (
              <span className={styles.mark} title={t.mark}>
                <Diamond />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
