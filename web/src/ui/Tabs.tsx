import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import { isKitGlyph, KitGlyph, type KitGlyphName } from './game/KitGlyph';
import { Icon, type IconName } from './Icon';
import { pageKeysOff } from './overlay';
import { startClip } from './ToggleClip';
import styles from './Tabs.module.css';

export interface TabsProps {
  tabs: Array<{
    id: string;
    label: string;
    icon: IconName | KitGlyphName;
    /** 右上红点的原因（缺权限、未就绪）；给了才有红点 */
    mark?: string | undefined;
    draft?: boolean;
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
  const steps = variant === 'steps';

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

  const latest = useRef({ index, go });
  latest.current = { index, go };
  useEffect(() => {
    if (!steps) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if ((k !== 'q' && k !== 'e') || pageKeysOff(e)) return;
      e.preventDefault();
      latest.current.go(latest.current.index + (k === 'q' ? -1 : 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [steps]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = tabs.length;
    const step: Record<string, number> = { ArrowRight: (index + 1) % n, ArrowLeft: (index - 1 + n) % n, Home: 0, End: n - 1 };
    if (!(e.key in step)) return;
    e.preventDefault();
    go(step[e.key]!);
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
            {t.draft && <span className={styles.draft}>{tr('tabs.draft')}</span>}
            {t.mark && <span className={styles.mark} title={t.mark} role="img" aria-label={t.mark} />}
          </button>
        );
      })}
    </div>
  );
}
