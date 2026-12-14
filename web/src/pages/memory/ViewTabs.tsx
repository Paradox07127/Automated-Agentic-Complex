import { useRef, type KeyboardEvent } from 'react';
import { Icon, type IconName } from '../../ui';
import { Diamond } from '../../ui/game';
import styles from './ViewTabs.module.css';

export interface ViewTab {
  id: string;
  label: string;
  icon: IconName;
  /** An orange diamond on the top edge; the words are its reason. */
  mark?: string | undefined;
  /** The plug-in it needs is off: a padlock in place of the icon, the words say why; it can still be picked. */
  dormant?: string | undefined;
  guide?: string | undefined;
}

/** 百科 icon tab group: a thin framed strip, the picked tab a dark block with its name, the others their icon only. The shell's Q / E and breadcrumb read it through `data-page-tabs`. */
export function ViewTabs({ tabs, value, label, onChange }: { tabs: ViewTab[]; value: string; label: string; onChange: (id: string) => void }) {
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
    <div className={styles.wrap} data-page-tabs="">
      <div role="tablist" aria-label={label} className={styles.tabs} onKeyDown={onKeyDown}>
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
              className={styles.tab}
              aria-selected={on}
              aria-label={t.label}
              aria-description={t.dormant ?? t.mark}
              tabIndex={on ? 0 : -1}
              title={t.dormant ?? t.label}
              data-tab={t.id}
              data-theme={on ? 'dark' : undefined}
              data-guide={t.guide}
              data-dormant={t.dormant ? '' : undefined}
              onClick={() => onChange(t.id)}
            >
              <Icon name={t.dormant ? 'lock' : t.icon} size={on ? 16 : 20} />
              {on && <span className={styles.name}>{t.label}</span>}
              {t.mark && (
                <span className={styles.mark} title={t.mark}>
                  <Diamond />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
