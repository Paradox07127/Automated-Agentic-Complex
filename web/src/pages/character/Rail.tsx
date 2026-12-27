import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { KitGlyphName } from '../../ui/game';
import type { NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { offReason, switchRoute } from '../../shell/switches';
import { RailCell } from './RailCell';
import { needsModel } from './operatorScene';
import styles from './Rail.module.css';

export type RailItem = 'overview' | 'look' | 'motion' | 'generate' | 'mocap' | 'voice' | 'persona';

interface Item {
  id: RailItem;
  icon: KitGlyphName;
}

const ITEMS: readonly Item[] = [
  { id: 'overview', icon: 'charinfo_icon' },
  { id: 'look', icon: 'backpack_icon' },
  { id: 'motion', icon: 'icon_profile_barbell' },
  { id: 'generate', icon: 'icon_explore' },
  { id: 'voice', icon: 'icon_profile_voice_2' },
  { id: 'persona', icon: 'icon_profile_record_2' },
];

/** The sections a plug-in makes. Off, one is locked, and its page still opens: it says how to turn it on, and the saved motions stay the user's. */
const PLUGIN: Partial<Record<RailItem, PluginId>> = { generate: 'motion_generation', mocap: 'motion_capture' };

interface RailProps {
  value: RailItem | 'mmd';
  canRender?: boolean;
  sub?: boolean;
  onGo: (item: RailItem) => void;
  onMmd?: (to: NavTarget) => void;
  onCurrent?: () => void;
}

export function Rail({ value, canRender = true, sub, onGo, onMmd, onCurrent }: RailProps) {
  const { t } = useTranslation(['character', 'common']);
  const plugins = usePlugins();
  const { dance } = plugins;
  const locked = (id: PluginId | undefined) => (id && !plugins[id] ? offReason(id) : undefined);
  const mmd: NavTarget = dance ? { page: 'character', pane: 'mmd' } : switchRoute('dance');
  const label: Record<RailItem, string> = {
    overview: t('common:nav.overview'),
    look: t('common:nav.appearance'),
    motion: t('common:nav.motions'),
    generate: t('common:nav.generate'),
    mocap: t('common:nav.mocap'),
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
  }, [names, canRender]);
  const cell = (x: Item) => (
    <RailCell
      key={x.id}
      label={label[x.id]}
      icon={x.icon}
      dormant={locked(PLUGIN[x.id])}
      current={x.id === value}
      onClick={() => (x.id !== value || sub ? onGo(x.id) : onCurrent?.())}
    />
  );
  return (
    <nav ref={nav} className={styles.rail} data-g="menu" aria-label={t('rail.label')} data-guide="char-sections">
      {ITEMS.filter((item) => canRender || !needsModel(item.id)).map(cell)}
      {canRender && (
        <>
          <i className={styles.ruler} aria-hidden="true" />
          <RailCell
            label={t('common:nav.dance')}
            icon="icon_jump_btn_character"
            dormant={locked('dance')}
            current={value === 'mmd'}
            onClick={() => (value === 'mmd' ? onCurrent?.() : onMmd?.(mmd))}
          />
          {cell({ id: 'mocap', icon: 'icon_common_live' })}
        </>
      )}
    </nav>
  );
}
