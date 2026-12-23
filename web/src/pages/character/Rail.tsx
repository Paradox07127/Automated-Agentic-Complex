import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { RailCell, type KitGlyphName } from '../../ui/game';
import type { NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import styles from './Rail.module.css';

export type RailItem = 'overview' | 'look' | 'motion' | 'voice' | 'persona';

const ITEMS: ReadonlyArray<{ id: RailItem; icon: KitGlyphName }> = [
  { id: 'overview', icon: 'charinfo_icon' },
  { id: 'look', icon: 'backpack_icon' },
  { id: 'motion', icon: 'icon_profile_barbell' },
  { id: 'voice', icon: 'icon_profile_voice_2' },
  { id: 'persona', icon: 'icon_profile_record_2' },
];

interface RailProps {
  value: RailItem | 'mmd';
  sub?: boolean;
  unsaved?: boolean;
  onGo: (item: RailItem) => void;
  onMmd?: (to: NavTarget) => void;
  onCurrent?: () => void;
}

export function Rail({ value, sub, unsaved, onGo, onMmd, onCurrent }: RailProps) {
  const { t } = useTranslation(['character', 'common']);
  const dance = usePlugins().dance;
  const mmd: NavTarget = dance ? { page: 'character', pane: 'mmd' } : switchRoute('dance');
  const label: Record<RailItem, string> = {
    overview: t('common:nav.overview'),
    look: t('common:nav.appearance'),
    motion: t('common:nav.motions'),
    voice: t('common:nav.voice'),
    persona: t('persona.title'),
  };
  const nav = useRef<HTMLElement>(null);
  const names = [...Object.values(label), t('common:nav.dance')].join('\n');
  // Measured at the full size: one name wider than its cell's padding leaves sets the whole rail a size smaller (data-tight).
  useLayoutEffect(() => {
    const rail = nav.current;
    if (!rail) return;
    const over = (x: HTMLElement) => {
      const cell = x.parentElement!;
      const pad = getComputedStyle(cell);
      return x.scrollWidth > cell.clientWidth - (parseFloat(pad.paddingLeft) || 0) - (parseFloat(pad.paddingRight) || 0);
    };
    const fit = () => {
      delete rail.dataset.tight;
      if ([...rail.querySelectorAll<HTMLElement>('[data-label]')].some(over)) rail.dataset.tight = '';
    };
    fit();
    void document.fonts?.ready.then(fit);
    const ro = new ResizeObserver(fit);
    ro.observe(rail);
    return () => ro.disconnect();
  }, [names]);
  return (
    <nav ref={nav} className={styles.rail} data-g="menu" aria-label={t('rail.label')} data-guide="char-sections">
      {ITEMS.map((x) => (
        <RailCell
          key={x.id}
          label={label[x.id]}
          icon={x.icon}
          current={x.id === value}
          mark={x.id === 'motion' && unsaved === true}
          onClick={() => (x.id !== value || sub ? onGo(x.id) : onCurrent?.())}
        />
      ))}
      <i className={styles.ruler} aria-hidden="true" />
      <RailCell
        label={t('common:nav.dance')}
        icon="icon_jump_btn_character"
        dormant={dance ? undefined : offReason('dance')}
        current={value === 'mmd'}
        onClick={() => (value === 'mmd' ? onCurrent?.() : onMmd?.(mmd))}
      />
    </nav>
  );
}
