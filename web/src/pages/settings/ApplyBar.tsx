import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Btn, Kbd, SRowFoot, StatusTag } from '../../ui';
import { FootBar } from '../../ui/game';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import type { GroupId } from '../../domain/pageTabs';
import { pluginKey } from '../../shell/plugins';
import { useSettings, type PageReset } from './ctx';
import { switchingText, useSwitching } from './flip';
import { labelOf, REGISTRY, useRowOff, useRowShown } from './registry';
import { draftNeedsAgentd } from './servicesDraft';
import styles from './ApplyBar.module.css';

/**
 * The page's foot. 设置 (.a-foot): 恢复这一页的默认值 at the left, the pointed or selected row's description (SRowFoot), drafts「未应用 N 项 [撤销] [应用]」
 * and saved changes that wait for a backend restart, each name opening its row, the backend gone, and ESC 返回 at the right.
 * `group` null (a search on screen) leaves the reset key out. 功能 (`features`): the same states in the dark foot bar, drawn only
 * while one of them is on, so the canvas and its details run to the window's bottom edge otherwise.
 */
export function ApplyBar({ group = null, features = false }: { group?: GroupId | null; features?: boolean }) {
  const { model, ro, roReason, agentdOff, goRow } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const reset = usePageReset(group);
  const drafts = Object.keys(model.draft).length;
  const needsAgentd = draftNeedsAgentd(Object.keys(model.draft));
  const switching = useSwitching(model);
  // A switch's restart reads as under way until SWITCH_RESTART_MS, then as a row that waits for a restart.
  const pending = Object.keys(model.pending).filter((id) => !switching.some((s) => pluginKey(s.id) === id));
  const waits = drafts > 0 || pending.length > 0 || switching.length > 0;
  const [rt] = useRuntimeSnapshot();
  // The shell restarts agentd through `stopped` and `starting`; a start that fails or times out leaves them. Without its
  // config the shell never starts agentd, and `stopped` stays.
  const agentd = rt?.processes.agentd.state;
  const starting = rt?.phase !== 'config_failed' && (agentd === 'stopped' || agentd === 'starting');
  // The shell says `running` once agentd answers it; this page reaches agentd a few seconds later, and the restart lasts till then,
  // but no longer than the shell's feed retry (at most 30 s apart) and this page's next ask (every 2 s) take.
  const [begun, setBegun] = useState(false);
  const [late, setLate] = useState(false);
  const reaching = agentdOff && begun && agentd === 'running';
  useEffect(() => {
    if (!reaching) return;
    const id = setTimeout(() => setLate(true), 32_000);
    return () => clearTimeout(id);
  }, [reaching]);
  const restarting = agentdOff && (starting || (reaching && !late));
  if (restarting !== begun) setBegun(restarting);
  if (!reaching && late) setLate(false);
  const status = (
    <span className={styles.status} role="status">
      {switching.length > 0 && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
          {switchingText(switching)}
        </span>
      )}
      {pending.length > 0 && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
          <Trans t={t} i18nKey="applyBar.pending" count={pending.length} components={{ num: <span className="num" /> }} />
          {pending.map((id, i) => (
            <span key={id}>
              {i > 0 && t('listSep')}
              <Btn variant="link" size="sm" onClick={() => goRow(id)}>
                {labelOf(id)}
              </Btn>
            </span>
          ))}
        </span>
      )}
      {drafts > 0 && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
          <Trans t={t} i18nKey="applyBar.drafts" count={drafts} components={{ num: <span className="num" /> }} />
        </span>
      )}
      {agentdOff && ((restarting && switching.length === 0) || !waits) && (
        <span className={styles.tip}>
          {restarting ? <StatusTag state="waiting" label={t('applyBar.restarting')} /> : <StatusTag state="broken" label={t('api.offline')} />} {t('applyBar.readOnly')}
        </span>
      )}
    </span>
  );
  const actions = (
    <>
      {pending.length > 0 && (
        <Btn size="sm" variant={drafts ? 'ghost' : 'primary'} loading={model.restarting || restarting} disabled={agentdOff} disabledReason={t('applyBar.agentdDown')} onClick={() => void model.restartBackend()}>
          {t('applyBar.restartNow')}
        </Btn>
      )}
      {drafts > 0 && (
        <span className={styles.choice}>
          <Btn size="sm" disabled={model.applying} disabledReason={t('applyBar.applying')} onClick={model.revertAll}>
            {t('common:actions.undo')}
          </Btn>
          <Btn size="sm" variant="primary" loading={model.applying} disabled={ro || (agentdOff && needsAgentd)} disabledReason={agentdOff && needsAgentd ? t('applyBar.agentdDown') : t('page.nativeRo')} onClick={() => void model.applyAll()}>
            {t('common:actions.apply')}
          </Btn>
        </span>
      )}
      {!waits && agentdOff && (
        <Btn size="sm" loading={model.restarting || restarting} onClick={() => void model.restartBackend()}>
          {t('common:actions.restartBackgroundService')}
        </Btn>
      )}
    </>
  );
  const bar = (
    <div role={waits ? 'region' : undefined} aria-label={waits ? t('applyBar.regionDrafts') : undefined} className={styles.bar}>
      {status}
      {actions}
    </div>
  );
  if (features && !waits && !agentdOff) return null;
  if (features)
    return (
      // FootBar is dark in both themes, so what lies on it is drawn for a dark ground.
      <div className={styles.dark} data-theme="dark">
        <FootBar label={t('applyBar.regionPage')} hint={<SRowFoot />} actions={bar} />
      </div>
    );
  return (
    <div role="group" aria-label={t('applyBar.regionPage')} className={styles.foot}>
      {reset && (
        <Btn
          size="lg"
          go
          disabled={reset.busy || reset.ro}
          disabledReason={reset.ro ? roReason : t('applyBar.saving')}
          onClick={() => (reset.n === 0 ? model.notify({ message: t('applyBar.resetNone') }) : reset.run())}
        >
          {t('applyBar.resetPage')}
        </Btn>
      )}
      <SRowFoot />
      {bar}
      <Kbd variant="bar" items={[{ keys: ['ESC'], label: t('applyBar.back') }]} />
    </div>
  );
}

/** The open group's 恢复这一页的默认值: the character groups hand theirs over (`pageReset`); the others put their config.json rows
 *  that show and are not held by an off plug-in back to the schema defaults, after a white card lists them. agentd's rows have
 *  no default on this side and stay as they are; a group with none of the others has no key. */
function usePageReset(group: GroupId | null): (PageReset & { ro?: boolean }) | null {
  const { model, ro, native, pageReset } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const shown = useRowShown();
  const off = useRowOff();
  if (group == null) return null;
  if (pageReset) return pageReset;
  const ids = REGISTRY.filter((r) => r.group === group && native?.rows[r.id] && shown(r.id) && !off(r.id)).map((r) => r.id);
  // AI 引擎 holds agentd's rows only: no key there.
  if (ids.length === 0) return null;
  const defaults = Object.fromEntries(ids.map((id) => [id, native!.rows[id]!.default]));
  const changed = ids.filter((id) => model.vals[id] !== defaults[id]);
  return {
    n: changed.length,
    busy: false,
    ro,
    run: () =>
      model.ask({
        title: t('applyBar.resetTitle'),
        warning: t('applyBar.resetCount', { count: changed.length }),
        list: changed.map((id) => labelOf(id)),
        confirmLabel: t('common:actions.resetToDefault'),
        onConfirm: async () => {
          if (await model.resetTo(defaults)) model.notify({ message: t('applyBar.resetDone'), severity: 'success' });
        },
      }),
  };
}
