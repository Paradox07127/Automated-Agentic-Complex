import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation('character');
  const choosing = p.current === '';
  return (
    <HeadBar
      label={t('heads.label')}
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
          title: c.damaged ? t('heads.damaged') : p.pending != null ? t('heads.switching') : on ? t('heads.current', { name: c.name })
            : p.offline && !choosing ? t('shared.notRunning') : p.importing ? t('heads.importing') : t('heads.switchTo', { name: c.name }),
        };
      })}
    />
  );
}

/** 总览左下两个键：圆形「只看模型」（只留它和舞台，镜头回正面）和方形九宫格「角色管理」（打开角色管理页）。 */
export function CharKeys(p: CharKeysProps) {
  const { t } = useTranslation('character');
  return (
    <div className={styles.keys} data-g="bottomMenu" data-char-keys="" data-bare={p.bare || undefined}>
      <button
        type="button"
        className={styles.bareKey}
        aria-label={t('keys.hideUi')}
        aria-pressed={p.bare}
        title={p.bare ? t('keys.showUi') : t('keys.modelOnly')}
        onClick={() => p.onBare(!p.bare)}
      >
        <Icon name="eye" size={16} />
      </button>
      <button type="button" className={styles.gridKey} aria-label={t('keys.manage')} title={t('keys.manage')} onClick={p.onManage} data-guide="char-manage">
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
