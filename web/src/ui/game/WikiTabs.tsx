import { useRef, type KeyboardEvent } from 'react';
import { Icon, type IconName } from '../Icon';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import { Diamond } from './Marks';
import styles from './WikiTabs.module.css';

interface WikiTab {
  id: string;
  label: string;
  icon: IconName;
  /** The game sprite drawn instead of the icon. */
  sprite?: KitGlyphName;
  mark?: string | undefined;
  dormant?: string | undefined;
  guide?: string | undefined;
}

/** 百科图标页签（纸面上） */
export interface WikiTabsProps {
  tabs: WikiTab[];
  value: string;
  label: string;
  onChange: (id: string) => void;
}

export function WikiTabs({ tabs, value, label, onChange }: WikiTabsProps) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const at = Math.max(0, tabs.findIndex((t) => t.id === value));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to == null) return;
    e.preventDefault();
    const j = (to + tabs.length) % tabs.length;
    onChange(tabs[j]!.id);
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
            {t.sprite && !t.dormant ? (
              <KitGlyph name={t.sprite} size={18} plain={<Icon name={t.icon} size={16} />} />
            ) : (
              <span className={styles.ic} aria-hidden="true">
                <Icon name={t.dormant ? 'lock' : t.icon} size={16} />
              </span>
            )}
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
