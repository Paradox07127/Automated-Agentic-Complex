import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import i18next from '../../i18n';
import { Btn, InfoTip } from '../../ui';
import { getPlugins, pluginKey, usePlugins } from '../../shell/plugins';
import { useControls } from './controls';
import { useSettings } from './ctx';
import type { Feature } from './featureState';
import { labelOf } from './registry';
import band from './band.module.css';
import styles from './rows.module.css';

/** The outbound kinds a finer switch narrows: left out while it is off. */
const NARROWED: ReadonlySet<string> = new Set(['wintext', 'web', 'typing', 'actions', 'shot', 'bgshot', 'agent_sessions', 'timeline']);
/** Outbound kinds the 外发总览 already names. */
const OUTBOUND_LABEL: Readonly<Record<string, () => string>> = {
  shot: () => i18next.t('settings:outbound.shot'),
  bgshot: () => i18next.t('settings:outbound.bgshot'),
  wintext: () => i18next.t('settings:outbound.wintext'),
  web: () => i18next.t('settings:outbound.web'),
  typing: () => i18next.t('settings:outbound.typing'),
  timeline: () => i18next.t('settings:outbound.timeline'),
  agent_sessions: () => i18next.t('plugins:coding_sessions'),
};

/** What a plug-in's ⓘ says: what it uses and costs, and that its switch restarts the backend where it does. */
export const bandTip = (id: PluginId): string =>
  i18next.t(`settings:band.${id}.tip`) + (PLUGINS.find((p) => p.id === id)!.restart === 'backend' ? i18next.t('settings:applyBar.note') : '');

/** What a plug-in sends out (plugins.json `outbound`), less what its finer switches hold back now. */
export function sendsOf(plugin: PluginId, value: (id: string) => unknown): string[] {
  const p = PLUGINS.find((x) => x.id === plugin)!;
  // Window text is Screen Awareness's switch: Read My Screen sends the window it reads whatever that switch says.
  const narrowed = (k: string) => NARROWED.has(k) && (k !== 'wintext' || (p.web.settings as readonly string[]).includes('features.wintext'));
  return (p.outbound as readonly string[])
    // Window text at 仅应用状态 sends no text.
    // The timeline is Screen Awareness's.
    .filter((k) => k !== 'timeline' || getPlugins().screen_awareness)
    .filter((k) => !narrowed(k) || (value(k === 'timeline' ? 'actions' : k) !== false && (k !== 'wintext' || value('grain') !== 'status')))
    .map((k) => OUTBOUND_LABEL[k]?.() ?? i18next.t(`settings:feature.outbound.${k as 'collaboration' | 'kernel' | 'tts' | 'motion' | 'mocap' | 'activity' | 'memory' | 'handoff'}`));
}

/** Why the card cannot be used, with the way to fix it: the account on AI 引擎, or the service set up in this card. */
export function Why({ f, plugin }: { f: Feature; plugin: PluginId }) {
  const { t } = useTranslation('settings');
  const { goRow } = useSettings();
  if (!f.why) return null;
  const service = f.missing[0];
  const card = service?.startsWith('tts') ? 'svc_tts' : `svc_${service}`;
  // The voice card shows the address of the interface picked, whichever of its services that is.
  const connect = () => {
    goRow(card);
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>(`[data-row^="${card}_"][data-row$="_url"] input`)?.focus());
  };
  return (
    <div className={band.why}>
      <span>{f.why}</span>
      {f.state === 'missing_account' && plugin !== 'screen_live' && (
        <Btn variant="link" size="sm" onClick={() => goRow(service === 'screen_live' ? 'plugins.screen_live' : 'kcur')}>
          {service === 'screen_live' ? i18next.t('plugins:screen_live') : t('feature.action.account')}
        </Btn>
      )}
      {f.state === 'missing_service' && service && (
        <Btn variant="link" size="sm" onClick={connect}>
          {t('feature.action.service')}
        </Btn>
      )}
    </div>
  );
}

/** The first-run guide's plug-in switch: name, ⓘ, the restart mark and what it does; its rows below while `open`, else the one line `fold`. */
export function Band({ plugin, fold, open, children }: { plugin: PluginId; fold: string; open: boolean; children: ReactNode }) {
  const { hl, native, model } = useSettings();
  const { t } = useTranslation('settings');
  const c = useControls();
  const id = pluginKey(plugin);
  const running = usePlugins()[plugin];
  const waits = model.vals[id] === true && !running;
  return (
    <>
      <div
        id={`set-${id}`}
        role="group"
        aria-labelledby={`set-${id}-title`}
        className={[band.band, hl === id && styles.hl].filter(Boolean).join(' ')}
        data-row={id}
        data-nav-target={`set-${id}`}
      >
        <div>
          <h4 className={band.bt}>
            <span id={`set-${id}-title`}>{labelOf(id)}</span>
            <InfoTip>{bandTip(plugin)}</InfoTip>
            {waits && (
              <span className={styles.mark} data-k="re">
                {t('marks.restart')}
              </span>
            )}
          </h4>
          <div className={band.bw}>{t(`band.${plugin}.desc`)}</div>
        </div>
        <div className={band.bctl}>{c.toggle(id, labelOf(id), !native, t('bandRow.unread'))}</div>
      </div>
      {open ? children : <div className={band.fold}>{t('bandRow.fold', { rows: fold })}</div>}
    </>
  );
}
