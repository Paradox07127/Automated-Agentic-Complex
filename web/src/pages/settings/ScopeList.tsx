import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { baseName } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge } from '../../bridge';
import { formatDuration, secToMs } from '../../domain';
import { bridgeFailure, codeText } from '../../domain/errorText';
import i18next from '../../i18n';
import { clock, createScope, failure, revokeScope } from './api';
import { useSettings } from './ctx';
import { Btn, Pill } from '../../ui';
import { labelOf } from './registry';
import { Slab } from './Slab';
import { scopeLive, type WireScope } from './wire';
import styles from './groups.module.css';

/** What a grant lets her read: its folders, then the files dropped on her. */
const granted = (s: WireScope) => [...s.roots.map((r) => r.path), ...(s.files ?? []).map((f) => f.path)];

/** 她能读的文件夹: agentd scopes (folders the role may read, where it writes), the default one, revoke. Folders come as picked handles. */
export function ScopeList() {
  const { t } = useTranslation('settings');
  const { model, ro: groupRo, agentdOff, caps, scopes, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const bridge = getBridge();
  const [adding, setAdding] = useState(false);
  const now = clock();
  const live = (scopes ?? []).filter((s) => scopeLive(s, now));
  const current = model.vals.scope;
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger', persistent: true });
  const pickFailed = (e: unknown) =>
    model.notify({ message: t('scope.pickFailed', { reason: codeText(bridgeFailure(e).code) ?? i18next.t('settingsGroups:shared.unknownReason') }), severity: 'warning' });

  const add = async () => {
    setAdding(true);
    try {
      let root;
      try {
        root = await bridge.files.pickFolder({ purpose: 'scope_root' });
      } catch (e) {
        return pickFailed(e);
      }
      if (!root) return model.notify({ message: t('scope.noFolder') });
      let out;
      try {
        out = await bridge.files.pickFolder({ purpose: 'scope_output' });
      } catch (e) {
        return pickFailed(e);
      }
      if (!out) return model.notify({ message: t('scope.noOutput') });
      await createScope(root, out).then(() => {
        reload('scopes');
        model.notify({ message: t('scope.granted', { name: root.displayName }), severity: 'success' });
      }, fail(t('scope.grantFailed', { name: root.displayName })));
    } finally {
      setAdding(false);
    }
  };
  const revoke = (s: WireScope) =>
    model.ask({
      title: t('scope.revokeTitle', { name: granted(s).map(baseName).join(t('listSep')) }),
      danger: true,
      warning: t('scope.revokeWarning'),
      // agentd's revoke cancels the runs that use this scope and takes its quotes out of the memory records.
      list: [t('scope.revokeList.runs'), t('scope.revokeList.memory')],
      note: t('scope.revokeNote'),
      confirmLabel: t('scope.revoke'),
      onConfirm: () =>
        revokeScope(s.scope_id).then(() => {
          reload('scopes');
          reload('runtime');
          // The revoke also cleared the observations, reports and memory runs other pages may hold.
          reload('purged');
          model.notify({ message: t('scope.revoked') });
        }, fail(t('scope.revokeFailed'))),
    });

  return (
    <Slab
      id="scope"
      indent
      title={labelOf('scope')}
      right={
        <Btn loading={adding} disabled={ro || !caps.nativeFilePicker} disabledReason={!caps.nativeFilePicker ? t('scope.noPicker') : agentdOff ? t('api.offline') : t('page.nativeRo')} onClick={() => void add()}>
          {t('scope.add')}
        </Btn>
      }
      desc={t('scope.desc')}
    >
      <ul className={styles.files}>
        {scopes == null && <li className={styles.t3}>—</li>}
        {live.map((s) => (
          <li key={s.scope_id}>
            <Pill>{s.files?.length ? t('scope.file') : t('scope.folder')}</Pill>
            <code className={styles.grow} title={`${granted(s).join(t('listSep'))} → ${s.output.path}\n${t('scope.outputTo', { path: s.output.path })}`}>
              {granted(s).join(t('listSep'))} → {s.output.path}
            </code>
            <span className={styles.t2}>{s.expires_at === null ? t('scope.untilRevoked') : t('scope.left', { duration: formatDuration(Math.max(0, secToMs(s.expires_at) - now)) })}</span>
            {current === s.scope_id ? (
              <b className={styles.t2}>{t('scope.default')}</b>
            ) : (
              !ro && (
                <Btn
                  variant="link"
                  onClick={() =>
                    void model.save({ scope: s.scope_id }, t('scope.defaultScope')).then((ok) => {
                      if (ok) model.notify({ message: t('model.changed', { label: t('scope.defaultScope') }), severity: 'success' });
                    })
                  }
                >
                  {t('scope.setDefault')}
                </Btn>
              )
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
