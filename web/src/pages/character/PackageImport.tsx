// 角色页「导入角色包」: the check of the picked packages, the confirm with 覆盖 per installed id, the install and its summary toast.
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type BridgeError } from '../../bridge';
import type { PackageCandidate, PackageRelation } from '../../bridge/character';
import { CATALOG_SYNC_UNCONFIRMED, catalogSyncWarning, failureLine, parseFailure } from '../../domain/errorText';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { Btn, Dialog, Switch } from '../../ui';
import { ErrorNotice } from '../../features/error';
import styles from './PackageImport.module.css';

type Item = { index: number; replace: boolean };

/** character_tool's reason for a package it could not check or install (`<code>: <detail>`) in one line. */
const packageReason = (reason: string | undefined) => failureLine(parseFailure(reason), 'import');

/** Why 覆盖 starts off for a package that is not newer. */
const note = (r: PackageRelation) =>
  r === 'older' || r === 'same_version_different_content' || r === 'damaged' ? i18next.t(`character:packages.relation.${r}`) : undefined;

/** What replacing the installed package keeps of the user's imports; null when they imported nothing into it. */
const importsNote = ({ outfits, motions }: { outfits: number; motions: number }) => {
  const parts = [
    outfits > 0 ? i18next.t('character:packages.kept.outfits', { count: outfits }) : null,
    motions > 0 ? i18next.t('character:packages.kept.motions', { count: motions }) : null,
  ].filter((p) => p !== null);
  return parts.length > 0 ? i18next.t('character:packages.kept.text', { parts: parts.join(i18next.t('character:packages.kept.join')) }) : null;
};

/** Whether a package has the 覆盖 switch: one whose id is installed, unless it is the same package, which the install skips. */
const replaceable = (c: PackageCandidate) => !('error' in c) && c.relation !== 'new' && c.relation !== 'same';

/** 覆盖 at first: on for a newer package only. */
const initialReplace = (candidates: PackageCandidate[]): Record<number, boolean> =>
  Object.fromEntries(candidates.filter(replaceable).map((c) => [c.index, !('error' in c) && c.relation === 'newer']));

/** The install request: each new package, and each installed one where 覆盖 is on. */
const installItems = (candidates: PackageCandidate[], replace: Record<number, boolean>): Item[] =>
  candidates.flatMap((c): Item[] => ('error' in c ? [] : c.relation === 'new' ? [{ index: c.index, replace: false }]
    : replaceable(c) && replace[c.index] ? [{ index: c.index, replace: true }] : []));

interface PackageDialogProps {
  candidates: PackageCandidate[];
  onInstall: (items: Item[]) => void;
  onCancel: () => void;
}

/** The check's packages, one per row: the name, the installed version → this one, and 覆盖 where the id is installed. */
function PackageDialog({ candidates, onInstall, onCancel }: PackageDialogProps) {
  const { t } = useTranslation(['character', 'common']);
  const [replace, setReplace] = useState(() => initialReplace(candidates));
  const items = installItems(candidates, replace);
  return (
    <Dialog
      open
      title={t('packages.title', { count: candidates.length })}
      onClose={onCancel}
      keepOnScrim
      footer={
        <>
          <Btn variant="secondary" kbd="esc" onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="primary" disabled={items.length === 0} disabledReason={t('packages.nothing')} onClick={() => onInstall(items)}>
            {t('packages.install', { count: items.length })}
          </Btn>
        </>
      }
    >
      <p>{t('packages.intro')}</p>
      <ul className={styles.list} aria-label={t('packages.list')}>
        {candidates.map((c) => {
          const name = 'error' in c ? c.file : c.name;
          const kept = replaceable(c) && replace[c.index] === true && !('error' in c) ? importsNote(c.installedImports) : null;
          const lost = replaceable(c) && replace[c.index] === true && !('error' in c) && c.chainsLost ? t('packages.chainsLost') : null;
          const why = 'error' in c ? null : [note(c.relation), kept, lost].filter(Boolean).join(t('packages.noteJoin'));
          const action = 'error' in c ? '' : c.relation === 'damaged' ? t('packages.repair') : t('packages.replace');
          return (
            <li key={c.index} className={styles.row} data-package={c.index} data-relation={'error' in c ? 'error' : c.relation}>
              <span className={styles.name}>
                <b>{name}</b>
                {why && <span className={styles.note}>{why}</span>}
                {'error' in c && <ErrorNotice inline failure={parseFailure(c.error)} component="import" />}
              </span>
              <span className={styles.ver}>
                {!('error' in c) && (c.installedVersion === null ? t('packages.new') : t('packages.version', { from: c.installedVersion, to: c.incomingVersion }))}
              </span>
              <span className={styles.act}>
                {replaceable(c) && (
                  <>
                    <span aria-hidden="true">{action}</span>
                    <Switch size="sm" checked={replace[c.index] === true} label={t('packages.switch', { action, name })}
                      onChange={(on) => setReplace((r) => ({ ...r, [c.index]: on }))} />
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

/** A rejected import op in one line. */
const opFailure = (e: unknown) => {
  const err = (e ?? {}) as Partial<BridgeError>;
  return err.code === 'not_implemented' ? i18next.t('character:packages.notSupported') : failureLine({ code: err.code ?? '', detail: err.detail }, 'import');
};

/** The import flow: `start` checks what the picker found; one new package installs at once, anything else asks first. `node` is the dialog. */
export function usePackageImport(toast: Toast, onRosterChanged: (installed: string[]) => void): { start: (folder?: boolean) => void; node: ReactNode } {
  const [check, setCheck] = useState<{ token: string; candidates: PackageCandidate[] } | null>(null);
  const unanswered = (e: unknown) => toast(i18next.t('character:shared.importFailed', { reason: opFailure(e) }), { severity: 'danger' });
  const install = (token: string, items: Item[]) =>
    void getBridge().character.importPackage({ step: 'install', token, items }).then((r) => {
      if (!r.ok) return toast(i18next.t('character:shared.importFailed', { reason: packageReason(r.reason) }), { severity: 'danger', persistent: true });
      const count = (o: string) => r.results.filter((x) => x.outcome === o).length;
      const installed = r.results.flatMap((x) => (x.outcome === 'installed' && x.id ? [x.id] : []));
      const unfinished = r.results.filter((x) => x.outcome === 'failed');
      const pending = unfinished.filter((x) => x.reason === CATALOG_SYNC_UNCONFIRMED);
      if (installed.length > 0 || pending.length > 0) onRosterChanged(installed);
      const failed = unfinished.filter((x) => x.reason !== CATALOG_SYNC_UNCONFIRMED);
      const pendingCount = pending.length > 0 ? i18next.t('character:packages.sum.pending', { count: pending.length }) : '';
      const details = unfinished.map((x) =>
        i18next.t('character:packages.sum.detail', { name: x.name, reason: x.reason === CATALOG_SYNC_UNCONFIRMED ? catalogSyncWarning() : packageReason(x.reason) }));
      const lost = r.results.flatMap((x) => x.notCarriedOver ?? []).map((name) => i18next.t('character:packages.sum.lost', { name }));
      const sum = i18next.t('character:packages.sum.text', {
        installed: count('installed'),
        skipped: count('skipped'),
        failed: failed.length,
        pending: pendingCount,
        details: details.join(''),
        lost: lost.join(''),
      });
      if (failed.length > 0) toast(sum, { severity: 'danger', persistent: true });
      else if (pending.length > 0 || lost.length > 0) toast(sum, { severity: 'warning', persistent: true });
      else toast(sum);
    }, unanswered);
  const start = (folder = false) =>
    void getBridge().character.importPackage({ step: 'check', folder }).then((r) => {
      if (!r.ok) {
        if (r.reason === 'cancelled') return toast(i18next.t('character:packages.canceled'));
        return toast(i18next.t('character:shared.importFailed', { reason: packageReason(r.reason) }), { severity: 'danger', persistent: true });
      }
      const only = r.candidates.length === 1 ? r.candidates[0] : undefined;
      if (only && !('error' in only) && only.relation === 'new') install(r.token, [{ index: only.index, replace: false }]);
      else setCheck({ token: r.token, candidates: r.candidates });
    }, unanswered);
  const node = check && (
    <PackageDialog
      key={check.token}
      candidates={check.candidates}
      onCancel={() => setCheck(null)}
      onInstall={(items) => {
        setCheck(null);
        install(check.token, items);
      }}
    />
  );
  return { start, node };
}
