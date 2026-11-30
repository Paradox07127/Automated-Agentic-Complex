// 角色页「导入角色包」: the check of the picked packages, the confirm with 覆盖 per installed id, the install and its summary toast.
import { useState, type ReactNode } from 'react';
import { getBridge } from '../../bridge';
import { checkPackages, installPackages, type PackageCandidate, type PackageRelation } from '../../bridge/character';
import type { Toast } from '../../features/character/feedback';
import { hostReason, NO_REASON } from '../../features/character/labels';
import { Btn, Dialog, Switch } from '../../ui';
import styles from './PackageImport.module.css';

type Item = { index: number; replace: boolean };

/** character_tool's reasons for a package it could not check or install; the code is the text before a colon. */
const CHECK_REASON: Record<string, string> = {
  unsupported_package_file: '不是角色包文件',
  missing_character_definition: '缺少 character.json',
  invalid_json: 'character.json 无法解析',
  unsupported_character_schema: '角色定义格式不受支持',
  invalid_character_id: '角色 ID 无效',
  invalid_character_version: '版本号无效',
  missing_display_name: '缺少角色名',
  character_definition_too_large: 'character.json 过大',
  duplicate_character_in_selection: '所选位置里有多个同一角色的包，只导入其中一个',
  invalid_package: '角色包内容损坏或格式不对',
  file_sha_mismatch: '文件校验不一致，角色包可能已损坏',
  file_length_mismatch: '文件校验不一致，角色包可能已损坏',
  missing_or_escaping_file: '角色包缺少文件',
  archive_unindexed_payload: '角色包里有清单之外的文件',
  file_manager_metadata_in_inventory: '角色包的文件清单含 .DS_Store 等系统文件',
  runtime_symlink: '角色包里有链接或快捷方式',
  character_installed_requires_replace: '已装同一角色，需打开覆盖',
  same_version_different_content: '与已装角色版本相同、内容不同',
  alias_collision: '角色别名与已装角色冲突',
};

/** A known code in words, else the host's reason; one neither knows is named by its code. */
const packageReason = (reason: string | undefined) => {
  const code = reason?.split(':')[0] ?? '';
  const host = hostReason(reason);
  return CHECK_REASON[code] ?? (host !== NO_REASON || !/^[a-z_]+$/.test(code) ? host : `角色包未通过检查（${code}）`);
};

/** Why 覆盖 starts off for a package that is not newer. */
const NOTE: Partial<Record<PackageRelation, string>> = { older: '比已装版本旧', same_version_different_content: '版本相同、内容不同' };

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
      title="导入角色包"
      onClose={onCancel}
      keepOnScrim
      footer={
        <>
          <Btn variant="secondary" onClick={onCancel}>
            取消
          </Btn>
          <Btn variant="primary" disabled={items.length === 0} disabledReason="没有要导入的角色包" onClick={() => onInstall(items)}>
            导入
          </Btn>
        </>
      }
    >
      <ul className={styles.list} aria-label="角色包">
        {candidates.map((c) => {
          const name = 'error' in c ? c.file : c.name;
          const note = 'error' in c ? packageReason(c.error) : NOTE[c.relation];
          return (
            <li key={c.index} className={styles.row} data-package={c.index} data-relation={'error' in c ? 'error' : c.relation}>
              <span className={styles.name}>
                <b>{name}</b>
                {note && <span className={styles.note}>{note}</span>}
              </span>
              <span className={styles.ver}>
                {!('error' in c) && (c.installedVersion === null ? `v${c.incomingVersion}` : `v${c.installedVersion} → v${c.incomingVersion}`)}
              </span>
              <span className={styles.act}>
                {replaceable(c) && (
                  <>
                    <span aria-hidden="true">覆盖</span>
                    <Switch checked={replace[c.index] === true} label={`覆盖 ${name}`} onChange={(on) => setReplace((r) => ({ ...r, [c.index]: on }))} />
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

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;

/** The import flow: `start` checks what the picker found; one new package installs at once, anything else asks first. `node` is the dialog. */
export function usePackageImport(toast: Toast, onInstalled: (ids: string[]) => void): { start: (folder?: boolean) => void; node: ReactNode } {
  const [check, setCheck] = useState<{ token: string; candidates: PackageCandidate[] } | null>(null);
  const unanswered = (e: unknown) =>
    toast(`导入未完成：${codeOf(e) === 'not_implemented' ? '当前版本暂不支持该功能' : '角色渲染进程无响应'}`, { severity: 'danger' });
  const install = (token: string, items: Item[]) =>
    void installPackages(getBridge().character, token, items).then((r) => {
      if (!r.ok) return toast(`导入未完成：${hostReason(r.reason)}`, { severity: 'danger', persistent: true });
      const count = (o: string) => r.results.filter((x) => x.outcome === o).length;
      const installed = r.results.flatMap((x) => (x.outcome === 'installed' && x.id ? [x.id] : []));
      if (installed.length > 0) onInstalled(installed);
      const failed = r.results.filter((x) => x.outcome === 'failed').map((x) => `；${x.name}：${packageReason(x.reason)}`);
      const sum = `成功 ${count('installed')}、跳过 ${count('skipped')}、失败 ${failed.length}${failed.join('')}`;
      if (failed.length > 0) toast(sum, { severity: 'danger', persistent: true });
      else toast(sum);
    }, unanswered);
  const start = (folder = false) =>
    void checkPackages(getBridge().character, folder).then((r) => {
      if (!r.ok) return r.reason === 'cancelled' ? toast('已取消导入') : toast(`导入未完成：${hostReason(r.reason)}`, { severity: 'danger', persistent: true });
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
