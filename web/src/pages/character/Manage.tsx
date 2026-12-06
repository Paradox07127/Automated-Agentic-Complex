import { useEffect, useRef, useState } from 'react';
import { getBridge, type CharacterEntry, type ImportState } from '../../bridge';
import type { CharacterProfile } from '../../domain';
import { ImportRun } from '../../features/character/ImportRun';
import { Btn, CharacterArt, Icon, IconBtn } from '../../ui';
import styles from './Manage.module.css';
import { OfflineRow } from './NameBlock';

export interface ManageProps {
  roster: CharacterEntry[];
  current: string;
  /** Target of a switch in progress; '' locks every row. */
  pending: string | null;
  /** Avatar not running: only the current one stays enabled. */
  offline: boolean;
  /** supervisor.state backoff seconds. */
  backoff: number | null;
  onRestart: () => void;
  /** A motion, appearance or MMD import is running: no switch until it ends. */
  importing: boolean;
  onPick: (c: CharacterProfile) => void;
  /** Absent when the shell cannot import packages; `folder` picks a folder where the picker cannot take both. */
  onImport?: ((folder?: boolean) => void) | undefined;
  /** Absent when the shell cannot uninstall packages; one confirm for all of them. */
  onRemove?: ((cs: CharacterProfile[]) => void) | undefined;
  /** Absent when the shell cannot export packages. */
  onExport?: ((c: CharacterProfile) => void) | undefined;
  /** A character package import running now. */
  run?: ImportState | null;
}

const MB = 1024 ** 2;
/** A package's size: whole MB, GB with one decimal from 1 GB. */
export const sizeText = (bytes: number) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MB))} MB`);

/** What the packages take on disk, a damaged one counting nothing; null when no size is known. */
export function bytesOf(cs: readonly CharacterProfile[]): number | null {
  const known = cs.filter((c) => !c.damaged && c.bytes !== undefined);
  return known.length === 0 ? null : known.reduce((n, c) => n + c.bytes!, 0);
}

/** 角色管理：全部角色一行一个，头像、名字、当前 / 在桌面、大小、导出和卸载；损坏的包换成「重新导入」。「多选」把行换成勾选框，上方深色条写已选几个、释放多少，一次卸载。 */
export function Manage(p: ManageProps) {
  const [multi, setMulti] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const chosen = p.roster.filter((c) => picked.has(c.id));
  const multiKey = useRef<HTMLButtonElement>(null);
  const cancelKey = useRef<HTMLButtonElement>(null);
  const was = useRef(multi);
  const leave = () => {
    setMulti(false);
    setPicked(new Set());
  };
  useEffect(() => {
    // The key that was pressed is gone: focus goes to the key that leaves this mode.
    if (was.current !== multi) (multi ? cancelKey : multiKey).current?.focus({ preventScroll: true });
    was.current = multi;
    if (!multi) return;
    // A confirm open over the list takes its own Esc.
    // Taken here, so the shell's Esc does not also go home.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target as Element | null)?.closest?.('[role="dialog"]')) return;
      e.preventDefault();
      leave();
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [multi]);

  const busy = p.pending != null ? '正在切换' : p.importing ? '导入中' : null;
  const total = bytesOf(p.roster);
  const freed = bytesOf(chosen);
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  return (
    <section className={styles.manage} aria-label="角色管理" data-manage="">
      <div className={styles.hd}>
        <h2>全部角色</h2>
        <i aria-hidden="true" />
        {total !== null && <span>共占用 {sizeText(total)}</span>}
      </div>
      {/* The list covers the stage's left column, so the offline row stands here. */}
      {p.offline && p.current !== '' && (
        <div className={styles.off}>
          <OfflineRow backoff={p.backoff} onRestart={p.onRestart} />
        </div>
      )}
      {multi ? (
        <div className={styles.bar} role="toolbar" aria-label="多选" data-theme="dark">
          <span className={styles.count} role="status">
            <b>已选 {chosen.length} 个</b>
            {freed !== null && <span>│ 释放 {sizeText(freed)}</span>}
          </span>
          <Btn variant="secondary" size="sm" onClick={() => setPicked(new Set(p.roster.map((c) => c.id)))}>
            全选
          </Btn>
          <Btn ref={cancelKey} variant="secondary" size="sm" onClick={leave}>
            取消选择
          </Btn>
          {p.onRemove && (
            <Btn
              variant="danger"
              size="sm"
              disabled={chosen.length === 0 || busy != null}
              disabledReason={busy ?? '先勾选要卸载的角色'}
              onClick={() => p.onRemove?.(chosen)}
            >
              卸载所选
            </Btn>
          )}
        </div>
      ) : (
        <div className={styles.tools}>
          {p.onImport && (
            <>
              <Btn variant="primary" size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.()}>
                导入角色包…
              </Btn>
              {!getBridge().capabilities.filesOrFolderPicker && (
                <Btn size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.(true)}>
                  导入文件夹…
                </Btn>
              )}
            </>
          )}
          {p.onRemove && (
            <Btn ref={multiKey} size="sm" onClick={() => setMulti(true)}>
              多选
            </Btn>
          )}
        </div>
      )}
      {p.run && (
        <div className={styles.run}>
          <ImportRun state={p.run} />
        </div>
      )}
      <ul className={styles.rows} aria-label="角色包">
        {p.roster.map((c) => {
          const on = c.id === p.current;
          const face = c.damaged ? (
            <span className={styles.face} data-bad="">
              <Icon name="warn" size={20} />
            </span>
          ) : (
            <span className={styles.face}>
              <CharacterArt src={c.head} kind="head" w={40} h={40} fallback={<Icon name="user" size={20} />} />
            </span>
          );
          const who = (
            <span className={styles.nm}>
              <b>{c.name}</b>
              {c.en && <em>{c.en}</em>}
            </span>
          );
          const tags = (
            <span className={styles.tags}>
              {on && <span data-tag="current">当前</span>}
              {c.active && <span data-tag="desk">在桌面</span>}
              {c.damaged && <span data-tag="bad">角色包损坏</span>}
            </span>
          );
          const size = <span className={styles.size}>{c.damaged ? '—' : c.bytes !== undefined ? sizeText(c.bytes) : ''}</span>;
          if (multi)
            return (
              <li key={c.id} className={styles.row} data-theme="dark">
                <label className={styles.pick}>
                  <input type="checkbox" className={styles.box} checked={picked.has(c.id)} aria-label={c.name} onChange={() => toggle(c.id)} />
                  {face}
                  <span className={styles.in}>
                    {who}
                    {tags}
                    {size}
                  </span>
                </label>
              </li>
            );
          return (
            <li key={c.id} className={styles.row} data-theme="dark">
              <button
                type="button"
                className={styles.who}
                data-target={p.pending === c.id || undefined}
                disabled={c.damaged || p.pending != null || (((p.offline && p.current !== '') || p.importing) && !on)}
                title={c.damaged ? '角色包损坏，可重新导入修复' : p.pending != null ? '正在切换' : on ? `${c.name} │ 当前`
                  : p.offline && p.current !== '' ? '角色未运行' : p.importing ? '导入中' : `切换到 ${c.name}`}
                onClick={() => !on && p.onPick(c)}
              >
                {face}
                {who}
              </button>
              <span className={styles.in}>
                {tags}
                {size}
                {c.damaged
                  ? p.onImport && (
                      <Btn variant="primary" size="sm" label={`重新导入 ${c.name}`} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.()}>
                        重新导入
                      </Btn>
                    )
                  : p.onExport && (
                      <Btn variant="secondary" size="sm" icon="upload" label={`导出 ${c.name}`} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onExport?.(c)}>
                        导出
                      </Btn>
                    )}
                {p.onRemove && <IconBtn icon="del" label={`卸载 ${c.name}`} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onRemove?.([c])} />}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
