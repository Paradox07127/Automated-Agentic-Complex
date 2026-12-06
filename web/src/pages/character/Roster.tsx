import type { Ref } from 'react';
import type { CharacterProfile } from '../../domain';
import { CharacterArt, Icon, IconBtn } from '../../ui';
import { HeadPick } from './charMotion';
import styles from './Roster.module.css';

export interface RosterProps {
  characters: CharacterProfile[];
  current: string;
  /** Target of a switch in progress. */
  pending: string | null;
  /** Avatar not running: only the current one stays enabled. */
  offline: boolean;
  /** A motion, appearance or MMD import is running: no switch until it ends. */
  importing?: boolean;
  onPick: (c: CharacterProfile) => void;
  /** Absent when the shell cannot import packages. */
  onImport?: () => void;
  /** A folder of packages, where the picker cannot take files and folders at once. */
  onImportFolder?: () => void;
  /** Absent when the shell cannot uninstall packages. */
  onRemove?: (c: CharacterProfile) => void;
  /** Absent when the shell cannot export packages. */
  onExport?: (c: CharacterProfile) => void;
  /** The nav, for charListIn. */
  listRef?: Ref<HTMLElement>;
}

export const pad2 = (n: number) => String(n).padStart(2, '0');
const MB = 1024 ** 2;
/** A package's size: whole MB, GB with one decimal from 1 GB. */
export const sizeText = (bytes: number) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MB))} MB`);

/** 全部角色：三列角色卡，头像、幽灵编号、右上角包大小和底部名字条，当前角色底边黄条、名字变黄；点别的角色发起切换，悬停时右上角换成导出和 ✕ 卸载，最后一格斜纹「导入角色」。 */
export function Roster({ characters, current, pending, offline, importing = false, onPick, onImport, onImportFolder, onRemove, onExport, listRef }: RosterProps) {
  // A damaged package can be imported again to repair it while she is not running.
  const importOffline = offline && current !== '' && !characters.some((c) => c.damaged);
  const importOff = pending != null ? '正在切换' : importOffline ? '角色未运行' : importing ? '导入中' : null;
  return (
    <nav ref={listRef} className={styles.roster} aria-label="角色名册" data-nav-target="roster" data-g="listSide">
      {characters.map((c, i) => {
        const on = c.id === current;
        return (
          <div key={c.id} className={styles.cell}>
            <button
              type="button"
              className={styles.rc}
              data-g="root"
              aria-current={on ? 'true' : undefined}
              data-target={pending === c.id || undefined}
              disabled={c.damaged || pending != null || (((offline && current !== '') || importing) && !on)}
              title={c.damaged ? '角色包损坏，可重新导入修复' : pending != null ? '正在切换' : on ? `${c.name} │ 当前` : importing ? '导入中' : `切换到 ${c.name}`}
              onClick={() => onPick(c)}
            >
              {on && <HeadPick />}
              <span className={styles.no} aria-hidden="true">
                {pad2(i + 1)}
              </span>
              <span className={styles.art} aria-hidden="true">
                <CharacterArt src={c.head} kind="head" w={84} h={84} fallback={<Icon name="user" size={32} />} />
              </span>
              {(c.damaged || c.bytes !== undefined) && <span className={styles.size}>{c.damaged ? '损坏' : sizeText(c.bytes!)}</span>}
              <span className={styles.name}>{c.name}</span>
            </button>
            {(onExport || onRemove) && (
              <span className={styles.acts}>
                {onExport && !c.damaged && <IconBtn icon="upload" shape="round" label={`导出 ${c.name}`} disabled={pending != null || importing} onClick={() => onExport(c)} />}
                {onRemove && <IconBtn icon="close" size="sm" label={`卸载 ${c.name}`} disabled={pending != null || importing} onClick={() => onRemove(c)} />}
              </span>
            )}
          </div>
        );
      })}
      {([[onImport, 'plus', '导入角色'], [onImportFolder, 'folder', '导入文件夹']] as const).map(([act, icon, label]) => act && (
        <button key={label} type="button" className={`${styles.rc} ${styles.add}`} data-g="root" disabled={importOff != null} title={importOff ?? label} onClick={() => act()}>
          <Icon name={icon} size={24} />
          <span>{label}</span>
        </button>
      ))}
    </nav>
  );
}
