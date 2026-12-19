import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CharacterEntry, type ImportState } from '../../bridge';
import type { CharacterProfile } from '../../domain';
import { ImportRun } from '../../features/character/ImportRun';
import { Btn, CharacterArt, Fraction, Icon, Pill } from '../../ui';
import { RoundKey } from '../../ui/game';
import { DeskTag } from './DeskTag';
import { headState } from './HeadStrip';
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
  /** She is hidden: onRestart shows her. */
  hidden?: boolean;
  onRestart: () => void;
  /** Back to 总览. */
  onBack: () => void;
  /** A motion, appearance or MMD import is running: no switch until it ends. */
  importing: boolean;
  onPick: (c: CharacterProfile) => void;
  /** Absent when the shell cannot import packages; `folder` picks a folder where the picker cannot take both. */
  onImport?: ((folder?: boolean) => void) | undefined;
  /** Absent when the shell cannot uninstall packages; one confirm for all of them. */
  onRemove?: ((cs: CharacterProfile[]) => void) | undefined;
  /** The roster is read again after an uninstall found it changed. */
  rereading?: boolean;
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

/** 角色管理：全部角色一行一个，头像（当前那位右上一枚编队标）、名字、版本、外观几套、在桌面、大小，行尾「导出」「卸载…」在悬停或聚焦时出现；损坏的包换成「重新导入」。「多选」把行换成勾选框，上方深色条写已选几个、释放多少，一次卸载。 */
export function Manage(p: ManageProps) {
  const { t } = useTranslation('character');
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
    // Esc leaves 多选, else goes back to 总览. A confirm open over the list takes its own Esc.
    // Taken here, so the shell's Esc does not also go home.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || (e.target as Element | null)?.closest?.('[role="dialog"], [role="alertdialog"]')) return;
      e.preventDefault();
      if (multi) leave();
      else p.onBack();
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [multi, p.onBack]);

  const busy = p.pending != null ? t('heads.switching') : p.importing ? t('heads.importing') : p.rereading ? t('page.rereading') : null;
  const total = bytesOf(p.roster);
  const freed = bytesOf(chosen);
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  return (
    <section className={styles.manage} aria-label={t('keys.manage')} data-manage="">
      <div className={styles.hd}>
        <RoundKey kind="back" size={32} label={t('manage.back')} onClick={p.onBack} />
        <h2>{t('manage.all')}</h2>
        <i aria-hidden="true" />
        {total !== null && <span className={styles.total}>{t('manage.total', { size: sizeText(total) })}</span>}
        {!multi && (
          <>
            {p.onRemove && (
              <Btn ref={multiKey} size="sm" onClick={() => setMulti(true)}>
                {t('manage.multi')}
              </Btn>
            )}
            {p.onImport && (
              <>
                {!getBridge().capabilities.filesOrFolderPicker && (
                  <Btn size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.(true)}>
                    {t('manage.importFolder')}
                  </Btn>
                )}
                <Btn variant="primary" size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.()} data-guide="char-import">
                  {t('manage.import')}
                </Btn>
              </>
            )}
          </>
        )}
      </div>
      {/* The list covers the stage's left column, so the offline row stands here. */}
      {p.offline && p.current !== '' && (
        <div className={styles.off}>
          <OfflineRow backoff={p.backoff} hidden={p.hidden === true} onRestart={p.onRestart} />
        </div>
      )}
      {multi && (
        <div className={styles.bar} role="toolbar" aria-label={t('manage.multi')} data-theme="dark">
          <span className={styles.sum} role="status">
            <b>{t('manage.picked')}</b>
            <Fraction value={chosen.length} total={p.roster.length} label={t('manage.picked')} />
            {freed !== null && <span>{t('manage.freed', { size: sizeText(freed) })}</span>}
          </span>
          <Btn variant="secondary" size="sm" onClick={() => setPicked(new Set(p.roster.map((c) => c.id)))}>
            {t('manage.selectAll')}
          </Btn>
          <Btn ref={cancelKey} variant="secondary" size="sm" onClick={leave}>
            {t('manage.leave')}
          </Btn>
          {p.onRemove && (
            <Btn
              variant="danger"
              size="sm"
              disabled={chosen.length === 0 || busy != null}
              disabledReason={busy ?? t('manage.pickFirst')}
              onClick={() => p.onRemove?.(chosen)}
            >
              {t('manage.removePicked')}
            </Btn>
          )}
        </div>
      )}
      {p.run && (
        <div className={styles.run}>
          <ImportRun state={p.run} />
        </div>
      )}
      <ul className={styles.rows} aria-label={t('packages.list')}>
        {p.roster.map((c) => {
          const head = headState(c, p, t);
          const on = head.on;
          const face = c.damaged ? (
            <span className={styles.face} data-bad="">
              <Icon name="warn" size={20} />
            </span>
          ) : (
            <span className={styles.face}>
              <CharacterArt src={c.head} kind="head" w={64} h={64} fallback={<Icon name="user" size={24} />} />
            </span>
          );
          const who = (
            <span className={styles.nm}>
              <b>{c.name}</b>
              {c.en && <em>{c.en}</em>}
              {/* Drawn at the head's top right; read after the name. */}
              {on && <span className={styles.cur} role="img" aria-label={t('manage.tag.current')} />}
            </span>
          );
          const looks = c.appearances.length;
          const facts = (
            <>
              <span className={styles.ver}>{c.damaged ? '—' : (c.version ?? '')}</span>
              <span className={styles.own}>{!c.damaged && looks > 0 && t('manage.outfits', { count: looks })}</span>
            </>
          );
          const tags = (
            <span className={styles.tags}>
              {c.active && <DeskTag />}
              {c.damaged && <Pill tone="warn">{t('manage.tag.damaged')}</Pill>}
            </span>
          );
          const size = <span className={styles.size}>{c.damaged ? '—' : c.bytes !== undefined ? sizeText(c.bytes) : ''}</span>;
          if (multi)
            return (
              <li key={c.id} className={styles.row} data-theme="dark" data-picked={picked.has(c.id) || undefined}>
                <label className={styles.pick}>
                  <input type="checkbox" className={styles.box} checked={picked.has(c.id)} aria-label={c.name} onChange={() => toggle(c.id)} />
                  {face}
                  {who}
                  <span className={styles.in}>
                    {facts}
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
                disabled={head.disabled}
                title={head.title}
                onClick={() => !on && p.onPick(c)}
              >
                {face}
                {who}
              </button>
              <span className={styles.in}>
                {facts}
                {tags}
                {c.damaged && p.onImport && (
                  <Btn size="sm" label={t('manage.reimportOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.()}>
                    {t('manage.reimport')}
                  </Btn>
                )}
                {((!c.damaged && p.onExport) || p.onRemove) && (
                  <span className={styles.acts}>
                    {!c.damaged && p.onExport && (
                      <Btn size="sm" label={t('manage.exportOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onExport?.(c)}>
                        {t('manage.export')}
                      </Btn>
                    )}
                    {p.onRemove && (
                      <Btn size="sm" label={t('manage.removeOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onRemove?.([c])}>
                        {t('manage.remove')}
                      </Btn>
                    )}
                  </span>
                )}
                {size}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
