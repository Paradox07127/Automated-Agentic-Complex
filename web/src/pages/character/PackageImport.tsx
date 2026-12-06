// 角色页「导入角色包」: the check of the picked packages, the confirm with 覆盖 per installed id, the install and its summary toast.
import { useState, type ReactNode } from 'react';
import { getBridge, type BridgeError } from '../../bridge';
import { checkPackages, installPackages, type PackageCandidate, type PackageRelation } from '../../bridge/character';
import { CATALOG_SYNC_UNCONFIRMED, CATALOG_SYNC_WARNING, failureLine, parseFailure } from '../../domain/errorText';
import type { Toast } from '../../features/character/feedback';
import { Btn, Dialog, Switch } from '../../ui';
import { ErrorNotice } from '../../ui/ErrorNotice';
import styles from './PackageImport.module.css';

type Item = { index: number; replace: boolean };

/** character_tool's reason for a package it could not check or install (`<code>: <detail>`) in one line. */
const packageReason = (reason: string | undefined) => failureLine(parseFailure(reason), 'import');

/** Why 覆盖 starts off for a package that is not newer. */
const NOTE: Partial<Record<PackageRelation, string>> = {
  older: '比已装版本旧', same_version_different_content: '版本相同、内容不同', damaged: '已安装的角色包损坏',
};

/** What replacing the installed package keeps of the user's imports; null when they imported nothing into it. */
const importsNote = ({ outfits, motions }: { outfits: number; motions: number }) => {
  const parts = [outfits > 0 ? `${outfits} 套服装` : null, motions > 0 ? `${motions} 个动作` : null].filter((p) => p !== null);
  return parts.length > 0 ? `你导入的 ${parts.join('、')}会装到新版本上` : null;
};

/** Whether a package has the 覆盖 switch: one whose id is installed in another form. */
const replaceable = (c: PackageCandidate) => !('error' in c) && c.relation !== 'new' && c.relation !== 'same';

/** 覆盖 at first: on for a newer package only. */
export const initialReplace = (candidates: PackageCandidate[]): Record<number, boolean> =>
  Object.fromEntries(candidates.filter(replaceable).map((c) => [c.index, !('error' in c) && c.relation === 'newer']));

/** The install request: each new package, and each installed one where 覆盖 is on. */
export const installItems = (candidates: PackageCandidate[], replace: Record<number, boolean>): Item[] =>
  candidates.flatMap((c): Item[] => ('error' in c || c.relation === 'same' ? [] : c.relation === 'new' ? [{ index: c.index, replace: false }]
    : replace[c.index] ? [{ index: c.index, replace: true }] : []));

export interface PackageDialogProps {
  candidates: PackageCandidate[];
  onInstall: (items: Item[]) => void;
  onCancel: () => void;
}

/** The check's packages, one per row: the name, the installed version → this one, and 覆盖 where the id is installed. */
export function PackageDialog({ candidates, onInstall, onCancel }: PackageDialogProps) {
  const [replace, setReplace] = useState(() => initialReplace(candidates));
  const items = installItems(candidates, replace);
  return (
    <Dialog
      open
      title={`导入 ${candidates.length} 个角色包？`}
      onClose={onCancel}
      keepOnScrim
      footer={
        <>
          <Btn variant="secondary" kbd="esc" onClick={onCancel}>
            取消
          </Btn>
          <Btn variant="primary" disabled={items.length === 0} disabledReason="没有要导入的角色包" onClick={() => onInstall(items)}>
            {`导入 ${items.length} 个`}
          </Btn>
        </>
      }
    >
      <p>已选的包都检查过了。已装的角色要不要覆盖，逐个选。</p>
      <ul className={styles.list} aria-label="角色包">
        {candidates.map((c) => {
          const name = 'error' in c ? c.file : c.name;
          const kept = replaceable(c) && replace[c.index] === true && !('error' in c) ? importsNote(c.installedImports) : null;
          const note = 'error' in c ? null : [NOTE[c.relation], kept].filter(Boolean).join('；');
          const action = !('error' in c) && c.relation === 'damaged' ? '修复已装的包' : '覆盖已装版本';
          return (
            <li key={c.index} className={styles.row} data-package={c.index} data-relation={'error' in c ? 'error' : c.relation}>
              <span className={styles.name}>
                <b>{name}</b>
                {note && <span className={styles.note}>{note}</span>}
                {'error' in c && <ErrorNotice inline failure={parseFailure(c.error)} component="import" />}
              </span>
              <span className={styles.ver}>
                {!('error' in c) && (c.installedVersion === null ? '新角色' : `已装 ${c.installedVersion} → ${c.incomingVersion}`)}
              </span>
              <span className={styles.act}>
                {replaceable(c) && (
                  <>
                    <span aria-hidden="true">{action}</span>
                    <Switch size="compact" checked={replace[c.index] === true} label={`${action}：${name}`}
                      onChange={(on) => setReplace((r) => ({ ...r, [c.index]: on }))} />
                  </>
                )}
                {!('error' in c) && c.relation === 'same' && '已安装'}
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
  return err.code === 'not_implemented' ? '当前版本暂不支持该功能' : failureLine({ code: err.code ?? '', detail: err.detail }, 'import');
};

/** The import flow: `start` checks what the picker found; one new package installs at once, anything else asks first. `node` is the dialog. */
export function usePackageImport(toast: Toast, onRosterChanged: (installed: string[]) => void): { start: (folder?: boolean) => void; node: ReactNode } {
  const [check, setCheck] = useState<{ token: string; candidates: PackageCandidate[] } | null>(null);
  const unanswered = (e: unknown) => toast(`导入未完成：${opFailure(e)}`, { severity: 'danger' });
  const install = (token: string, items: Item[]) =>
    void installPackages(getBridge().character, token, items).then((r) => {
      if (!r.ok) return toast(`导入未完成：${packageReason(r.reason)}`, { severity: 'danger', persistent: true });
      const count = (o: string) => r.results.filter((x) => x.outcome === o).length;
      const installed = r.results.flatMap((x) => (x.outcome === 'installed' && x.id ? [x.id] : []));
      const unfinished = r.results.filter((x) => x.outcome === 'failed');
      const pending = unfinished.filter((x) => x.reason === CATALOG_SYNC_UNCONFIRMED);
      if (installed.length > 0 || pending.length > 0) onRosterChanged(installed);
      const failed = unfinished.filter((x) => x.reason !== CATALOG_SYNC_UNCONFIRMED);
      const pendingCount = pending.length > 0 ? `、同步待确认 ${pending.length}` : '';
      const details = unfinished.map((x) => `；${x.name}：${x.reason === CATALOG_SYNC_UNCONFIRMED ? CATALOG_SYNC_WARNING : packageReason(x.reason)}`);
      const lost = r.results.flatMap((x) => x.notCarriedOver ?? []).map((name) => `；「${name}」没能装到新版本上`);
      const sum = `成功 ${count('installed')}、跳过 ${count('skipped')}、失败 ${failed.length}${pendingCount}${details.join('')}${lost.join('')}`;
      if (failed.length > 0) toast(sum, { severity: 'danger', persistent: true });
      else if (pending.length > 0 || lost.length > 0) toast(sum, { severity: 'warning', persistent: true });
      else toast(sum);
    }, unanswered);
  const start = (folder = false) =>
    void checkPackages(getBridge().character, folder).then((r) => {
      if (!r.ok) return r.reason === 'cancelled' ? toast('已取消导入') : toast(`导入未完成：${packageReason(r.reason)}`, { severity: 'danger', persistent: true });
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
