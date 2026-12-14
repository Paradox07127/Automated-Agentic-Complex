import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PermissionKind } from '../../bridge';
import i18next from '../../i18n';
import { Btn, InfoTip } from '../../ui';
import type { PluginId } from '../../shell/plugins';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { useControls } from './controls';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import band from './band.module.css';
import styles from './rows.module.css';

const bandText = (id: PluginId, perms?: PermissionKind[]) => ({
  get desc() {
    return i18next.t(`settings:band.${id}.desc`);
  },
  get tip() {
    return i18next.t(`settings:band.${id}.tip`);
  },
  ...(perms ? { perms } : {}),
});

/** `desc`, the line under the name, says in one sentence what switching it on gives; `tip`, the ⓘ, says what it reads and sends, what it needs and costs, and that it waits for a restart. */
export const BAND: Record<PluginId, { desc: string; tip: string; perms?: PermissionKind[] }> = {
  light_ai: bandText('light_ai'),
  voice: bandText('voice', ['microphone']),
  screen_awareness: bandText('screen_awareness', ['accessibility', 'screenRecording']),
  screen_reading: bandText('screen_reading', ['screenRecording']),
  coding_sessions: bandText('coding_sessions'),
  daily_brief: bandText('daily_brief'),
  computer_use: bandText('computer_use', ['accessibility', 'screenRecording']),
  personal_agent: bandText('personal_agent'),
  external_access: bandText('external_access'),
  motion_generation: bandText('motion_generation'),
  motion_capture: bandText('motion_capture'),
  scene_studio: bandText('scene_studio'),
  harness_bridge: bandText('harness_bridge'),
};

export interface BandProps {
  plugin: PluginId;
  /** The child rows' names, for the folded line while the capability is off. */
  fold?: string;
  /** Override whether child rows show (onboarding reads saved config directly instead of running plug-ins). */
  open?: boolean;
  /** 重启后台服务 beside the restart mark; the first-run guide, which may not restart it, offers its own 重新连接. */
  restartable?: boolean;
  /** The capability's one reading, saved on and off with it: no row of its own. */
  also?: string;
  /** Runs as the user flips the switch, for a value agentd keeps rather than config.json. */
  onFlip?: (on: boolean) => void;
  children?: ReactNode;
}

/** A capability's parent switch band (TitleNode): name, ⓘ, the one-line description, ✕ per permission it needs and lacks, and the switch; its rows below while on, one folded line while off. */
export function Band({ plugin, fold, open, restartable = true, also, onFlip, children }: BandProps) {
  const { perms, hl, goRow, native, model, agentdOff } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const c = useControls();
  const id = pluginKey(plugin);
  const b = BAND[plugin];
  // Rows open once the switch is saved on, before the backend restarts into it; a switch saved off keeps them while it still runs.
  const running = usePlugins()[plugin];
  const saved = model.vals[id] === true;
  const on = open ?? (saved || running);
  // Only a missing permission shows; the ⓘ names the ones it needs.
  const need = perms.filter((p) => b.perms?.includes(p.kind) && p.state !== 'granted' && p.state !== 'loading' && p.state !== 'unread');
  const flip = (next: boolean) => {
    model.set(id, next, also ? { [also]: next } : undefined);
    onFlip?.(next);
  };
  return (
    <>
      <div
        id={`set-${id}`}
        role="group"
        aria-labelledby={`set-${id}-title`}
        className={[styles.band, band.band, hl === id && styles.hl].filter(Boolean).join(' ')}
        data-row={id}
        data-nav-target={`set-${id}`}
      >
        <div>
          <h4 className={band.bt}>
            <span id={`set-${id}-title`}>{labelOf(id)}</span>
            <InfoTip>{b.tip}</InfoTip>
            {saved && !running && (
              <>
                <span className={styles.mark} data-k="re">
                  {t('marks.restart')}
                </span>
                {restartable && (
                  <Btn size="sm" loading={model.restarting} disabled={agentdOff} disabledReason={t('applyBar.agentdDown')} onClick={() => void model.restartBackend()}>
                    {t('common:actions.restartBackgroundService')}
                  </Btn>
                )}
              </>
            )}
          </h4>
          <div className={band.bw}>{b.desc}</div>
        </div>
        <div className={band.bctl}>
          {need.map((p) => (
            <button key={p.kind} type="button" className={band.need} data-miss="" title={t('bandRow.missingPerm', { perm: p.label })} onClick={() => goRow(p.kind, 'perm')}>
              ✕ {p.label}
            </button>
          ))}
          {c.toggle(id, labelOf(id), !native, t('bandRow.unread'), flip)}
        </div>
      </div>
      {on
        ? children
        : fold && (
            <div className={band.fold}>{t('bandRow.fold', { rows: fold })}</div>
          )}
    </>
  );
}
