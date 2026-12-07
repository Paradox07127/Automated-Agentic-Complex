import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { formatDuration, secToMs } from '../../domain';
import { clock, createScope, failure, revokeScope } from './api';
import { useSettings } from './ctx';
import { Btn, Pill } from '../../ui';
import { labelOf } from './registry';
import { Slab } from './Slab';
import type { WireScope } from './wire';
import styles from './groups.module.css';

const name = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** 她能读的文件夹: agentd scopes (folders the role may read, where it writes), the default one, revoke. Folders come as picked handles. */
export function ScopeList() {
  const { t } = useTranslation('settings');
  const { model, ro: groupRo, agentdOff, caps, scopes, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const bridge = getBridge();
  const now = clock();
  const live = (scopes ?? []).filter((s) => !s.revoked && secToMs(s.expires_at) > now);
  const current = model.vals.scope;
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger', persistent: true });

  const add = async () => {
    const root = await bridge.files.pickFolder({ purpose: 'scope_root' });
    if (!root) return model.notify({ message: t('scope.noFolder') });
    const out = await bridge.files.pickFolder({ purpose: 'scope_output' });
    if (!out) return model.notify({ message: t('scope.noOutput') });
    await createScope(root, out).then((s) => {
      reload('scopes');
      model.notify({ message: t('scope.granted', { name: root.displayName, duration: formatDuration(secToMs(s.expires_at - s.created_at)) }) });
    }, fail(t('scope.grantFailed', { name: root.displayName })));
  };
  const revoke = (s: WireScope) =>
    model.ask({
      title: t('scope.revokeTitle', { name: name(s.roots[0]?.path ?? '') }),
      danger: true,
      warning: t('scope.revokeWarning'),
      // agentd's revoke cancels every run and clears these stores, whichever scope fed them.
      list: [t('scope.revokeList.runs'), t('scope.revokeList.context'), t('scope.revokeList.report'), t('scope.revokeList.memory')],
      note: t('scope.revokeNote'),
      confirmLabel: t('scope.revoke'),
      onConfirm: () =>
        revokeScope(s.scope_id).then(() => {
          reload('scopes');
          reload('runtime');
          model.notify({ message: t('scope.revoked') });
        }, fail(t('scope.revokeFailed'))),
    });

  return (
    <Slab
      id="scope"
      indent
      title={labelOf('scope')}
      right={
        <Btn disabled={ro || !caps.nativeFilePicker} disabledReason={t('scope.noPicker')} onClick={() => void add()}>
          {t('scope.add')}
        </Btn>
      }
      desc={t('scope.desc')}
    >
      <ul className={styles.files}>
        {scopes == null && <li className={styles.t3}>—</li>}
        {live.map((s) => (
          <li key={s.scope_id}>
            <Pill>{t('scope.folder')}</Pill>
            <code className={styles.grow} title={`${s.roots.map((r) => r.path).join(t('listSep'))} → ${s.output.path}\n${t('scope.outputTo', { path: s.output.path })}`}>
              {s.roots.map((r) => r.path).join(t('listSep'))} → {s.output.path}
            </code>
            <span className={styles.t2}>{t('scope.left', { duration: formatDuration(Math.max(0, secToMs(s.expires_at) - now)) })}</span>
            {current === s.scope_id ? (
              <b className={styles.t2}>{t('scope.default')}</b>
            ) : (
              !ro && <Btn variant="link" onClick={() => void model.save({ scope: s.scope_id }, t('scope.defaultScope'))}>{t('scope.setDefault')}</Btn>
            )}
            {!ro && (
              <Btn variant="danger" size="sm" onClick={() => revoke(s)}>
                {t('scope.revoke')}
              </Btn>
            )}
          </li>
        ))}
        {scopes != null && live.length === 0 && <li className={styles.t3}>{t('scope.empty')}</li>}
      </ul>
    </Slab>
  );
}
