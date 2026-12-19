// 统计页两种视图共用的块：数字块一行、右栏「她 | 动作 | 应用」、开关关着时的说明。
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { tKey } from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { switchRoute } from '../../shell/switches';
import type { PluginId } from '../../shell/plugins';
import { Btn } from '../../ui';
import { GameSeg, NumBlock, StatPanel } from '../../ui/game';
import type { BriefClip, Stance } from './briefDay';
import { STANCES } from './briefDay';
import { Tally } from './Charts';
import type { Go } from './nav';
import { hm, ms } from './stats';
import s from './Stats.module.css';

export interface Kpi {
  id: string;
  label: string;
  value: ReactNode;
  /** The value as words, for the block's name. */
  said: string;
  unit?: string;
  note?: ReactNode;
  warn?: boolean;
  /** Opens what the figure counts; `to` ends its button's name. */
  open?: { run: () => void; to: string };
}

/** The number blocks, the first one wide. */
export function Kpis({ list }: { list: Kpi[] }) {
  const { t } = useTranslation('overview');
  return (
    <div className={s.kpis} style={{ '--n': list.length - 1 } as CSSProperties}>
      {list.map((k, i) => (
        <div key={k.id} role="group" aria-label={`${k.label} ${k.said}`} className={s.kpi} data-kpi={k.id} data-big={i === 0 || undefined}>
          {k.open && <button type="button" className={s.hit} title={typeof k.note === 'string' ? k.note : undefined} aria-label={t('stats.kpi.open', { name: k.label, value: k.said, to: k.open.to })} onClick={k.open.run} />}
          <NumBlock label={k.label} value={k.value} {...(k.unit && { unit: k.unit })} note={k.note} warn={k.warn ?? false} />
        </div>
      ))}
    </div>
  );
}

/** What a switched-off feature leaves out, and the card that turns it on. */
export function OffNote({ plugin, what, go }: { plugin: PluginId; what: string; go: Go }) {
  const { t } = useTranslation('overview');
  return (
    <div className={s.off} role="note">
      <span>{what}</span>
      <Btn size="sm" variant="ghost" onClick={() => go(switchRoute(plugin))}>
        {t('stats.turnOn', { name: tKey(`plugins:${plugin}`) })}
      </Btn>
    </div>
  );
}

export type SideTab = 'her' | 'clips' | 'apps';
const SIDE_TABS: SideTab[] = ['her', 'clips', 'apps'];

/** The right column: her, the clips she played, the apps you used. */
export function Side({ title, tab, onTab, her, clips, apps }: { title: string; tab: SideTab; onTab: (t: SideTab) => void; her: ReactNode; clips: ReactNode; apps: ReactNode }) {
  const { t } = useTranslation('overview');
  return (
    <StatPanel
      title={title}
      right={<GameSeg width="auto" label={t('stats.side.label')} value={tab} onChange={(v) => onTab(v as SideTab)} options={SIDE_TABS.map((id) => ({ value: id, label: t(`stats.side.${id}`) }))} />}
    >
      <div key={tab} className={s.list}>{tab === 'her' ? her : tab === 'clips' ? clips : apps}</div>
    </StatPanel>
  );
}

/** Her stances as bars with their minutes. */
export function StanceRows({ states }: { states: Record<Stance, number> | null }) {
  const { t } = useTranslation('overview');
  if (!states) return <p className={s.sub}>{t('stats.her.noStates')}</p>;
  const top = Math.max(1, ...STANCES.map((k) => states[k]));
  return (
    <>
      {STANCES.map((k) => (
        <Tally
          key={k}
          name={t(`stats.state.${k}`)}
          frac={states[k] / top}
          tone={k}
          value={hm(states[k])}
        />
      ))}
    </>
  );
}

/** The clips she played longest, with how often. */
export function ClipRows({ clips }: { clips: BriefClip[] }) {
  const { t } = useTranslation('overview');
  const dev = useDevMode();
  if (clips.length === 0) return <p className={s.sub}>{t('stats.clips.none')}</p>;
  const top = Math.max(1, ...clips.map((c) => c.seconds));
  // agentd names a clip it has no name for by its key.
  const name = (c: BriefClip) => (c.label !== c.key || dev ? c.label : t('stats.clips.unknown'));
  return (
    <>
      {clips.map((c) => (
        <Tally
          key={c.key}
          name={name(c)}
          title={name(c)}
          frac={c.seconds / top}
          tone="clip"
          value={
            <>
              {ms(c.seconds)}
              <em>×{c.plays}</em>
            </>
          }
        />
      ))}
    </>
  );
}

/** Apps by foreground minutes, then sites. */
export function AppRows({ apps, sites, note }: { apps: Array<{ name: string; minutes: number }>; sites?: Array<{ host: string; minutes: number }>; note?: string | undefined }) {
  const { t } = useTranslation('overview');
  const top = Math.max(1, ...apps.map((a) => a.minutes), ...(sites ?? []).map((x) => x.minutes));
  return (
    <>
      {apps.length === 0 && <p className={s.sub}>{t('stats.apps.none')}</p>}
      {apps.map((a) => (
        <Tally key={a.name} name={a.name} title={a.name} frac={a.minutes / top} tone="app" value={hm(a.minutes)} />
      ))}
      {sites && sites.length > 0 && (
        <>
          <p className={s.sub}>{t('stats.apps.sites')}</p>
          {sites.map((x) => (
            <Tally key={x.host} name={x.host} title={x.host} frac={x.minutes / top} tone="site" value={hm(x.minutes)} />
          ))}
        </>
      )}
      {note && <p className={s.sub}>{note}</p>}
    </>
  );
}
