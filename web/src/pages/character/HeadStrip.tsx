import type { RefObject } from 'react';
import type { CharacterEntry, ImportState } from '../../bridge';
import { HeadBar } from '../../features/character/HeadBar';
import { ImportRun } from '../../features/character/ImportRun';
import type { CharacterProfile } from '../../domain';
import { Icon } from '../../ui';
import styles from './HeadStrip.module.css';

export interface HeadStripProps {
  roster: CharacterEntry[];
  current: string;
  /** Target of a switch in progress. */
  pending: string | null;
  offline: boolean;
  importing: boolean;
  onPick: (c: CharacterProfile) => void;
  /** The heads, for charListIn. */
  listRef?: RefObject<HTMLDivElement | null>;
}

export interface CharKeysProps {
  /** Opens 角色管理. */
  onManage: () => void;
  /** A character package import running now. */
  run?: ImportState | null;
  bare: boolean;
  /** 只看模型. */
  onBare: (bare: boolean) => void;
}

/** 顶栏中间一排头像（每页都有）：点头像直接换人；当前那位全亮带细圈、右上角绿点；切换中、导入中、角色未运行时不能换人。 */
export function HeadStrip(p: HeadStripProps) {
  const choosing = p.current === '';
  return (
    <HeadBar
      label="角色头像"
      viewed={p.current}
      listRef={p.listRef}
      onPick={(id) => {
        const c = p.roster.find((r) => r.id === id);
        if (c) p.onPick(c);
      }}
      heads={p.roster.map((c) => {
        const on = c.id === p.current;
        return {
          id: c.id,
          name: c.name,
          head: c.head,
          using: on,
          target: p.pending === c.id,
          bad: c.damaged === true,
          disabled: c.damaged || p.pending != null || (((p.offline && !choosing) || p.importing) && !on),
          title: c.damaged ? '角色包损坏，可重新导入修复' : p.pending != null ? '正在切换' : on ? `${c.name} │ 当前`
            : p.offline && !choosing ? '角色未运行' : p.importing ? '导入中' : `切换到 ${c.name}`,
        };
      })}
    />
  );
}

/** 总览左下两个键：圆形「只看模型」（只留它和舞台，镜头回正面）和方形九宫格「角色管理」（打开角色管理页）。 */
export function CharKeys(p: CharKeysProps) {
  return (
    <div className={styles.keys} data-g="bottomMenu" data-char-keys="" data-bare={p.bare || undefined}>
      <button
        type="button"
        className={styles.bareKey}
        aria-label="隐藏界面"
        aria-pressed={p.bare}
        title={p.bare ? '显示界面' : '只看模型'}
        onClick={() => p.onBare(!p.bare)}
      >
        <Icon name="eye" size={16} />
      </button>
      <button type="button" className={styles.gridKey} aria-label="角色管理" title="角色管理" onClick={p.onManage} data-guide="char-manage">
        <Icon name="grid" size={16} />
      </button>
      {p.run && (
        <div className={styles.run}>
          <ImportRun state={p.run} />
        </div>
      )}
    </div>
  );
}
