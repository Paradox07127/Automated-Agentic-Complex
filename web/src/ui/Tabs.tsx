import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import { isKitGlyph, KitGlyph, type KitGlyphName } from './game/KitGlyph';
import { Icon, type IconName } from './Icon';
import { stepTab } from './overlay';
import { startClip } from './fx/ToggleClip';
import styles from './Tabs.module.css';

export interface TabsProps {
  tabs: Array<{
    id: string;
    label: string;
    icon: IconName | KitGlyphName;
    /** 右上红点的原因（缺权限、未就绪）；给了才有红点 */
    mark?: string | undefined;
    gap?: boolean;
    ariaLabel?: string;
  }>;
  variant?: 'steps';
  value: string;
  label?: string;
  onChange?: (id: string) => void;
}

export function Tabs({ tabs, value, label, variant, onChange }: TabsProps) {
  const { t: tr } = useTranslation('ui');
  const sel = tabs.findIndex((t) => t.id === value);
  const index = Math.max(0, sel);
  const root = useRef<HTMLDivElement>(null);

  const prev = useRef(value);
  useLayoutEffect(() => {
    const old = prev.current;
    if (old === value) return;
    prev.current = value;
    const cell = (id: string) => root.current?.querySelector<HTMLElement>(`[data-tab="${id}"]`);
    startClip(gameClips.tabSelectOut, cell(old));
    startClip(gameClips.tabSelectIn, cell(value));
    // Q / E pick without focusing; focus left on a tab moves with the pick so it never rings a tab that is not selected.
    if (root.current?.contains(document.activeElement)) cell(value)?.focus();
  }, [value]);

  const go = (i: number) => {
    const id = tabs[i]?.id;
    if (id !== undefined && id !== value) onChange?.(id);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const to = stepTab(e.key, index, tabs.length);
    if (to === undefined) return;
    e.preventDefault();
    go(to);
  };

  return (
    <div ref={root} role="tablist" className={styles.tabs} data-stub="Tabs" data-variant={variant} aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((t, i) => {
        const why = t.mark && tr('tabs.markTitle', { label: t.label, mark: t.mark });
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            className={styles.tab}
            aria-selected={i === sel}
            aria-label={t.ariaLabel}
            tabIndex={i === index ? 0 : -1}
            data-tab={t.id}
            data-gap={t.gap || undefined}
            // The bare name: the command bar writes it after the page's name.
            title={t.label}
            onClick={() => go(i)}
          >
            <span className={styles.slc} data-g={i === sel ? 'slc' : 'flash'} aria-hidden="true" />
            <span className={styles.ic} data-g={i === sel ? 'slcIcon' : 'icon'} title={why}>
              {isKitGlyph(t.icon) ? <KitGlyph name={t.icon} size={24} /> : <Icon name={t.icon} size={24} />}
            </span>
            <span className={styles.name} title={why}>
              {t.label}
            </span>
            {t.mark && <span className={styles.mark} title={t.mark} role="img" aria-label={t.mark} />}
          </button>
        );
      })}
    </div>
  );
}
