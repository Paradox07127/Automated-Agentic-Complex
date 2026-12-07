import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { CharacterEntry, ImportState } from '../../bridge';
import { HeadBar } from '../../features/character/HeadBar';
import { ImportRun } from '../../features/character/ImportRun';
import type { CharacterProfile } from '../../domain';
import { Btn, CharacterArt, Icon } from '../../ui';
import styles from './HeadStrip.module.css';
import pop from './RosterPop.module.css';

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

export interface CharKeysProps extends Omit<HeadStripProps, 'listRef'> {
  /** Opens 角色管理. */
  onManage: () => void;
  /** A character package import running now. */
  run?: ImportState | null;
  bare: boolean;
  /** 只看模型. */
  onBare: (bare: boolean) => void;
}

/** Whether a head can be picked now and what its tooltip says: no switch while one runs, an import runs or she is not running. */
function headState(c: CharacterEntry, p: Omit<HeadStripProps, 'listRef'>, t: TFunction<'character'>) {
  const on = c.id === p.current;
  const choosing = p.current === '';
  return {
    on,
    disabled: c.damaged === true || p.pending != null || (((p.offline && !choosing) || p.importing) && !on),
    title: c.damaged ? t('heads.damaged') : p.pending != null ? t('heads.switching') : on ? t('heads.current', { name: c.name })
      : p.offline && !choosing ? t('shared.notRunning') : p.importing ? t('heads.importing') : t('heads.switchTo', { name: c.name }),
  };
}

/** 顶栏中间一排头像（每页都有）：点头像直接换人；当前那位全亮带细圈、右上角绿点；切换中、导入中、角色未运行时不能换人。 */
export function HeadStrip(p: HeadStripProps) {
  const { t } = useTranslation('character');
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
        const h = headState(c, p, t);
        return { id: c.id, name: c.name, head: c.head, using: h.on, target: p.pending === c.id, bad: c.damaged === true, disabled: h.disabled, title: h.title };
      })}
    />
  );
}

/** 总览左下两个键：圆形「只看模型」（只留它和舞台，镜头回正面）和方形九宫格「全部角色」（向上弹出头像矩阵，点头像换人，标题行「管理」打开角色管理页）。 */
export function CharKeys(p: CharKeysProps) {
  const { t } = useTranslation('character');
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const gridKey = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !boxRef.current?.contains(e.target as Node) && setOpen(false);
    // Taken here, so the shell's Esc does not also go home.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpen(false);
      gridKey.current?.focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={boxRef} className={styles.keys} data-g="bottomMenu" data-char-keys="" data-bare={p.bare || undefined}>
      <button
        type="button"
        className={styles.bareKey}
        aria-label={t('keys.hideUi')}
        aria-pressed={p.bare}
        title={p.bare ? t('keys.showUi') : t('keys.modelOnly')}
        onClick={() => (setOpen(false), p.onBare(!p.bare))}
      >
        <Icon name="eye" size={16} />
      </button>
      <button
        ref={gridKey}
        type="button"
        className={styles.gridKey}
        aria-label={t('manage.all')}
        title={t('manage.all')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-guide="char-manage"
      >
        <Icon name="grid" size={16} />
      </button>
      {open && (
        <div className={pop.pop} role="dialog" aria-label={t('manage.all')} data-theme="dark">
          <div className={pop.hd}>
            <span>{t('manage.all')}</span>
            <i aria-hidden="true" />
            <Btn variant="secondary" size="sm" onClick={() => (setOpen(false), p.onManage())} data-guide="char-manage-open">
              {t('keys.manageShort')}
            </Btn>
          </div>
          <nav className={pop.grid} aria-label={t('manage.all')}>
            {p.roster.map((c) => {
              const h = headState(c, p, t);
              return (
                <button
                  key={c.id}
                  type="button"
                  className={pop.card}
                  aria-current={h.on ? 'true' : undefined}
                  data-target={p.pending === c.id || undefined}
                  disabled={h.disabled}
                  title={h.title}
                  onClick={() => (setOpen(false), !h.on && p.onPick(c))}
                >
                  <span className={pop.art} aria-hidden="true">
                    {c.damaged ? <Icon name="warn" size={24} /> : <CharacterArt src={c.head} kind="head" w={84} h={84} fallback={<Icon name="user" size={32} />} />}
                  </span>
                  <span className={pop.name}>{c.name}</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}
      {p.run && (
        <div className={styles.run}>
          <ImportRun state={p.run} />
        </div>
      )}
    </div>
  );
}
