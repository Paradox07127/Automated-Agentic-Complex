import { useTranslation } from 'react-i18next';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { useSettings } from './ctx';
import { KERNEL_LABEL, SVC } from './fields';
import { Btn, Pill } from '../../ui';
import { REGISTRY } from './registry';
import { Slab } from './Slab';
import styles from './groups.module.css';

/** One data type that can leave the machine: on (null: an agentd switch it depends on was not read), and the row its switch lives on. */
export interface OutRow {
  key: string;
  label: string;
  row: string;
  /** What of the type leaves, when a setting narrows it. */
  detail?: string;
  on: boolean | null;
}

/** privacy.py `saved_consent`: the window text `screen_context_level` (setting `grain`) lets out. */
const GRAIN_DETAIL: Record<string, string> = {
  get status() { return i18next.t('settingsItems:options.screen_context_level.status'); },
  get focused() { return i18next.t('settingsItems:options.screen_context_level.focused'); },
  get window() { return i18next.t('settingsItems:options.screen_context_level.window'); },
};

/** Whether the selected role kernel is a cloud model; null when the kernel was not read. Pi on a keyless local service is held to loopback by agentd. */
function kernelCloud(kernel: unknown, acct: unknown): boolean | null {
  if (typeof kernel !== 'string' || !(kernel in KERNEL_LABEL)) return null;
  if (kernel !== 'pi') return true;
  return typeof acct === 'string' ? acct !== 'local_no_auth' : null;
}

function allowed(...states: Array<boolean | null>): boolean | null {
  if (states.includes(false)) return false;
  return states.includes(null) ? null : true;
}

/** Each observation type the role kernel interprets, and whether it goes to the cloud under the switches on this page. */
export function useOutboundRows(): OutRow[] {
  const { model, perms } = useSettings();
  const plugins = usePlugins();
  const on = (id: string) => {
    const value = model.value(id);
    return typeof value === 'boolean' ? value : null;
  };
  const shot = perms.find((p) => p.kind === 'screenRecording')?.state;
  const cloud = kernelCloud(model.value('kernel'), model.value('acct'));
  const grain = model.value('grain');
  const windowText = typeof grain === 'string' ? grain !== 'status' : null;
  // A row's data is collected only while the plug-in owning the row is on.
  const active = (id: string) => {
    const p = REGISTRY.find((r) => r.id === id)?.plugin;
    return !p || plugins[p];
  };
  const toCloud = (id: string, permitted: boolean | null = true) => allowed(active(id), on(id), permitted, cloud);
  return [
    { key: 'shot', label: i18next.t('settings:outbound.shot'), row: 'shot', on: toCloud('shot', shot ? shot === 'granted' : null) },
    // At `status` saved_consent turns window text off whatever its own switch says.
    { key: 'wintext', label: i18next.t('settings:outbound.wintext'), row: 'wintext', ...(typeof grain === 'string' && { detail: GRAIN_DETAIL[grain] }), on: toCloud('wintext', windowText) },
    { key: 'web', label: i18next.t('settings:outbound.web'), row: 'web', on: toCloud('web') },
    { key: 'typing', label: i18next.t('settings:outbound.typing'), row: 'typing', on: toCloud('typing') },
    { key: 'agent_sessions', label: i18next.t('plugins:coding_sessions'), row: 'agent_sessions', on: toCloud('agent_sessions') },
  ];
}

/** 会离开这台电脑的: the types sent out now and where to (kernel and service), whether redaction is on, and the way to today's screenshots on 每日简报. */
export function OutboundPlate() {
  const { diag, model, goPage, goRow } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const rows = useOutboundRows();
  const out = rows.filter((r) => r.on === true);
  const unread = rows.some((r) => r.on == null);
  const kernel = String(model.value('kernel') ?? '');
  const svc = String(model.value('svc') ?? '');
  const dest = kernel === 'pi' ? `Pi │ ${SVC.find((o) => o.value === svc)?.label ?? t('outbound.modelService')}` : (KERNEL_LABEL[kernel] ?? t('rows.kernel'));
  const mask = model.value('mask');
  return (
    <Slab id="out" variant="plate" label={t('outbound.label')}>
      <div className={styles.out}>
        <span className={styles.outLbl}>{REGISTRY.find((r) => r.id === 'out')?.label}</span>
        <span className={styles.flow}>
          {out.map((r) => (
            <Btn key={r.key} variant="ghost" size="sm" tip={t('outbound.goRow')} onClick={() => goRow(r.row)}>
              {r.detail ? t('outbound.withDetail', { label: r.label, detail: r.detail }) : r.label}
            </Btn>
          ))}
          {out.length === 0 && <Pill dashed>{unread ? t('outbound.unread') : t('outbound.none')}</Pill>}
          <span className={styles.to}>
            → <b>{dest}</b> │ {t('outbound.mask', { state: mask === true ? t('common:status.on') : mask === false ? t('outbound.off') : '—' })}
          </span>
        </span>
        {diag.screenshots && <Btn variant="link" onClick={() => goPage({ page: 'overview', tab: 'tm' })}>{t('outbound.shots')}</Btn>}
      </div>
    </Slab>
  );
}
