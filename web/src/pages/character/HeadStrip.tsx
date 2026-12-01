import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { getBridge, type CharacterEntry, type ImportState } from '../../bridge';
import { ImportRun } from '../../features/character/ImportRun';
import type { CharacterProfile } from '../../domain';
import { CharacterArt, Icon, IconBtn } from '../../ui';
import { HeadPick } from './charMotion';
import { DeskGlyph } from './NameBlock';
import { pad2, Roster } from './Roster';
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
  /** Absent when the shell cannot import packages; `folder` picks a folder where the picker cannot take both. */
  onImport?: ((folder?: boolean) => void) | undefined;
  /** A character package import running now. */
  run?: ImportState | null;
  /** Absent when the shell cannot uninstall packages. */
  onRemove?: ((c: CharacterProfile) => void) | undefined;
  /** Absent when the shell cannot export packages. */
  onExport?: ((c: CharacterProfile) => void) | undefined;
  bare: boolean;
  onBare: (bare: boolean) => void;
  /** The heads, for charlistnode_in. */
  listRef?: Ref<HTMLDivElement>;
}

/** 左边的头像条（只在总览）：点头像直接换人，桌面上那位左上蓝标，末尾「+」导入角色包；左下是名册三角键（全部角色和导入）和「只看模型」。 */
export function HeadStrip(p: HeadStripProps) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const rosterKey = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !boxRef.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const cur = p.roster.find((c) => c.id === p.current);
  const choosing = p.current === '';
  const importOffline = p.offline && !choosing && !p.roster.some((c) => c.damaged);
  return (
    <div className={styles.strip} data-g="listSide" data-bare={p.bare || undefined}>
      <div ref={p.listRef} className={styles.heads} role="group" aria-label="角色头像">
        {p.roster.map((c) => {
          const on = c.id === p.current;
          return (
            <Cell
              key={c.id}
              label={c.name}
              current={on}
              target={p.pending === c.id}
              disabled={c.damaged || p.pending != null || (((p.offline && !choosing) || p.importing) && !on)}
              title={c.damaged ? '角色包损坏，可重新导入修复' : p.pending != null ? '正在切换' : on ? `${c.name} │ 当前`
                : p.offline && !choosing ? '角色未运行' : p.importing ? '导入中' : `切换到 ${c.name}`}
              onClick={() => !on && p.onPick(c)}
            >
              {on && <HeadPick />}
              <span className={styles.face}>
                <CharacterArt src={c.head} kind="head" w={60} h={60} fallback={<Icon name="user" size={24} />} />
              </span>
              {c.active && (
                <span className={styles.desk} aria-hidden="true">
                  <DeskGlyph />
                </span>
              )}
            </Cell>
          );
        })}
        {p.onImport && (
          <Cell
            label="导入角色包"
            disabled={p.pending != null || importOffline || p.importing}
            title={p.pending != null ? '正在切换' : importOffline ? '角色未运行' : p.importing ? '导入中' : '导入角色包'}
            onClick={() => p.onImport?.()}
          >
            <span className={styles.face}>
              <Icon name="plus" size={24} />
            </span>
          </Cell>
        )}
      </div>
      <div ref={boxRef} className={styles.keys} data-g="bottomMenu">
        <span className={styles.list}>
          <IconBtn ref={rosterKey} icon="grid" label={cur ? `切换角色，当前 ${cur.name}` : '切换角色，当前无角色'} expanded={open} onClick={() => setOpen((v) => !v)} />
        </span>
        <span className={styles.bareKey}>
          <IconBtn icon="eye" label="隐藏界面" pressed={p.bare} onClick={() => (setOpen(false), p.onBare(!p.bare))} />
          <span className={styles.lbl} aria-hidden="true">
            只看模型
          </span>
        </span>
        {open && (
          <div className={pop.pop} role="dialog" aria-label="全部角色">
            <div className={pop.popHd}>
              全部角色
              <span className={pop.popN} aria-hidden="true">
                {pad2(p.roster.length)}
              </span>
            </div>
            <Roster
              characters={p.roster}
              current={p.current}
              pending={p.pending}
              offline={p.offline}
              importing={p.importing}
              onPick={(c) => (setOpen(false), c.id !== p.current && p.onPick(c))}
              {...(p.onImport ? { onImport: () => (setOpen(false), p.onImport?.()) } : {})}
              {...(p.onImport && !getBridge().capabilities.filesOrFolderPicker ? { onImportFolder: () => (setOpen(false), p.onImport?.(true)) } : {})}
              {...(p.onRemove ? { onRemove: (c: CharacterProfile) => {
                // The row disappears before confirmation opens. Give the dialog a connected return target.
                rosterKey.current?.focus({ preventScroll: true });
                setOpen(false);
                p.onRemove?.(c);
              } } : {})}
              {...(p.onExport ? { onExport: (c: CharacterProfile) => (setOpen(false), p.onExport?.(c)) } : {})}
            />
          </div>
        )}
        {!open && p.run && (
          <div className={styles.run}>
            <ImportRun state={p.run} />
          </div>
        )}
      </div>
    </div>
  );
}

interface CellProps {
  label: string;
  current?: boolean;
  target?: boolean;
  disabled: boolean;
  title: string;
  onClick: () => void;
  children: ReactNode;
}

/** A cell of the strip: a head, or 「+」 after them. */
function Cell(c: CellProps) {
  return (
    <button
      type="button"
      className={styles.head}
      data-g="root"
      aria-label={c.label}
      aria-current={c.current ? 'true' : undefined}
      data-target={c.target || undefined}
      disabled={c.disabled}
      title={c.title}
      onClick={c.onClick}
    >
      {c.children}
    </button>
  );
}
