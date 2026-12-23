import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Btn, Kbd, SRowFoot, StatusTag } from '../../ui';
import { FootBar } from '../../ui/game';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import type { GroupId } from '../../domain/pageTabs';
import { useSettings, type PageReset } from './ctx';
import { switchingText } from './flip';
import { labelOf, REGISTRY, useRowOff, useRowShown } from './registry';
import { draftNeedsAgentd } from './servicesDraft';
import styles from './ApplyBar.module.css';

/** The page's foot; `group` null (a search on screen) leaves the reset key out, `features` draws the dark bar only while it has a state to show. */
export function ApplyBar({ group = null, features = false }: { group?: GroupId | null; features?: boolean }) {
  const { model, ro, roReason, agentdOff } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const reset = usePageReset(group);
  const drafts = Object.keys(model.draft).length;
  const needsAgentd = draftNeedsAgentd(Object.keys(model.draft));
  const [rt] = useRuntimeSnapshot();
  // Without its config the shell never starts agentd, and `stopped` stays.
  const agentd = rt?.processes.agentd.state;
  const starting = !rt?.config_error && (agentd === 'stopped' || agentd === 'starting');
  const [begun, setBegun] = useState(false);
  const [late, setLate] = useState(false);
  const reaching = agentdOff && begun && agentd === 'running';
  useEffect(() => {
    if (!reaching) return;
    // The shell's feed retry (at most 30 s apart) plus this page's next ask (every 2 s).
    const id = setTimeout(() => setLate(true), 32_000);
    return () => clearTimeout(id);
  }, [reaching]);
  const restarting = agentdOff && (starting || (reaching && !late));
  if (restarting !== begun) setBegun(restarting);
  if (!reaching && late) setLate(false);
  // A restart that did not come back reads as not running.
  const switching = Object.keys(model.pending).length > 0 && (!agentdOff || restarting);
  const waits = drafts > 0 || switching;
  const status = (
    <span className={styles.status} role="status">
      {switching && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
          {switchingText(model)}
        </span>
      )}
      {drafts > 0 && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
          <Trans t={t} i18nKey="applyBar.drafts" count={drafts} components={{ num: <span className="num" /> }} />
        </span>
      )}
      {agentdOff && ((restarting && !switching) || !waits) && (
        <span className={styles.tip}>
          {restarting ? <StatusTag state="waiting" label={t('applyBar.restarting')} /> : <StatusTag state="broken" label={t('api.offline')} />} {t('applyBar.readOnly')}
        </span>
      )}
    </span>
  );
  const actions = (
    <>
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
    <div role={waits ? 'region' : undefined} aria-label={waits ? t('applyBar.regionDrafts') : undefined} className={styles.bar} data-unsaved={drafts > 0 || undefined}>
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

/** 恢复这一页的默认值: a character group's own `pageReset`, else the group's config.json rows back to the schema defaults; agentd's rows have none on this side. */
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
