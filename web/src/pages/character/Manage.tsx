import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { CharacterProfile } from '../../domain';
import { ImportRun } from '../../features/character/ImportRun';
import { Btn, CharacterArt, Fraction, Pill } from '../../ui';
import { FormationMark, headState, PickBar, PkgHead, PkgRow, RoundKey } from '../../ui/game';
import { packBusy } from './HeadStrip';
import { sizeText } from './labels';
import styles from './Manage.module.css';
import { OfflineRow, UnloadableRow } from './NameBlock';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import type { Failure } from '../../domain/errorText';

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
  /** The picker of `onImport` is open: its key waits. */
  picking?: 'files' | 'folder' | null | undefined;
  /** Makes a character of the user's own model again; absent when the shell cannot. */
  onRebuild?: ((c: CharacterProfile) => void) | undefined;
  /** Absent when the shell cannot uninstall packages; one confirm for all of them. */
  onRemove?: ((cs: CharacterProfile[]) => void) | undefined;
  /** The roster is read again after an uninstall found it changed. */
  rereading?: boolean;
  /** Absent when the shell cannot export packages. */
  onExport?: ((c: CharacterProfile) => void) | undefined;
  /** A character package import running now. */
  run?: ImportState | null;
  /** Why the current one's package does not load while she is not running; null when that is not why. */
  unloadable?: Failure | null;
}

/** A day as `MM.DD` (样机「10.02 装上」). */
export const monthDay = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
};

/** The first one besides `id` whose package is readable and was not refused by the renderer. */
export const otherThan = (roster: readonly CharacterEntry[], id: string) => roster.find((c) => c.id !== id && !c.damaged && !c.loadFailure);

/** What the packages take on disk, a damaged one counting nothing; null when no size is known. */
export function bytesOf(cs: readonly CharacterProfile[]): number | null {
  const known = cs.filter((c) => !c.damaged && c.bytes !== undefined);
  return known.length === 0 ? null : known.reduce((n, c) => n + c.bytes!, 0);
}

/** 角色管理：全部角色一行一个，头像（当前那位右上一枚编队标）、名字、版本、外观几套、在桌面、大小，行尾「导出」「卸载…」在悬停或聚焦时出现；自己模型做的角色写来源，行尾是「重做」，没有「导出」；损坏的包换成「重新导入」。「多选」把行换成勾选框，上方深色条写已选几个、释放多少，一次卸载。 */
export function Manage(p: ManageProps) {
  const { t } = useTranslation('character');
  const g = useTranslation('game').t;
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

  const busy = packBusy(p, t);
  const failureOf = (c: CharacterEntry) => (c.damaged ? null : ((c.id === p.current ? p.unloadable : null) ?? c.loadFailure ?? null));
  const cantLoad = p.roster.flatMap((c) => {
    const failure = failureOf(c);
    return failure ? [{ c, failure }] : [];
  });
  const away = otherThan(p.roster, p.current);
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
      <PkgHead
        back={<RoundKey kind="back" size={32} label={t('manage.back')} onClick={p.onBack} />}
        title={t('manage.all')}
        total={total !== null && <Trans t={t} i18nKey="manage.total" values={{ size: sizeText(total) }} components={{ b: <b /> }} />}
      >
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
                  <Btn size="sm" disabled={busy != null} disabledReason={busy ?? undefined} loading={p.picking === 'folder'} onClick={() => p.onImport?.(true)}>
                    {t('manage.importFolder')}
                  </Btn>
                )}
                <Btn variant="primary" size="sm" icon="plus" disabled={busy != null} disabledReason={busy ?? undefined} loading={p.picking === 'files'} onClick={() => p.onImport?.()} data-guide="char-import">
                  {t('manage.import')}
                </Btn>
              </>
            )}
          </>
        )}
      </PkgHead>
      {/* The list covers the stage's left column, so the offline row stands here. */}
      {p.offline && p.current !== '' && !cantLoad.some(({ c }) => c.id === p.current) && (
        <div className={styles.off}>
          <OfflineRow backoff={p.backoff} hidden={p.hidden === true} onRestart={p.onRestart} />
        </div>
      )}
      {cantLoad.map(({ c, failure }) => (
        <div key={c.id} className={styles.off}>
          <UnloadableRow
            title={t('name.unloadableOf', { name: c.name })}
            failure={failure}
            busy={busy}
            onReimport={p.onImport && (() => p.onImport?.())}
            // Another one already stands in for one who is not the current; the shell switches only while a renderer runs.
            onSwitchAway={c.id === p.current && !p.offline && away ? () => p.onPick(away) : undefined}
          />
        </div>
      ))}
      {multi && (
        <div className={styles.pick}>
          <PickBar
            label={t('manage.multi')}
            count={
              <span role="status">
                {t('manage.picked')} <Fraction value={chosen.length} total={p.roster.length} label={t('manage.picked')} />
                {freed !== null && <> {t('manage.freed', { size: sizeText(freed) })}</>}
              </span>
            }
            actions={
              <>
                <Btn variant="text" size="sm" onClick={() => setPicked(new Set(p.roster.map((c) => c.id)))}>
                  {t('manage.selectAll')}
                </Btn>
                <Btn ref={cancelKey} variant="text" size="sm" onClick={leave}>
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
              </>
            }
          />
        </div>
      )}
      {p.run && (
        <div className={styles.run}>
          <ImportRun state={p.run} />
        </div>
      )}
      <ul className={styles.rows} data-multi={multi || undefined} aria-label={t('packages.list')} data-theme="dark">
        {p.roster.map((c) => {
          const head = headState(c, p, g);
          const looks = c.appearances.length;
          const motions = c.imports?.motions ?? 0;
          const own = c.damaged
            ? undefined
            : [c.origin ? t('manage.own') : looks > 0 ? t('manage.outfits', { count: looks }) : '', motions > 0 ? t('manage.motions', { count: motions }) : ''].filter(Boolean).join(' · ') || undefined;
          const row = {
            head: <CharacterArt src={c.head} name={c.name} kind="head" w={64} h={64} />,
            ...(head.on ? { mark: <FormationMark label={t('manage.tag.current')} /> } : {}),
            name: c.name,
            en: c.en,
            version: c.damaged ? '—' : (c.version ?? ''),
            sub: c.installedAt != null && !c.damaged ? t('manage.installed', { date: monthDay(c.installedAt) }) : undefined,
            own,
            size: c.damaged ? '—' : c.bytes !== undefined ? sizeText(c.bytes) : '',
            bad: c.damaged === true,
          };
          if (multi) return <PkgRow key={c.id} {...row} tags={c.active && <Pill tone="neutral">{t('manage.tag.desk')}</Pill>} pick={{ checked: picked.has(c.id), onChange: () => toggle(c.id), label: c.name }} />;
          return (
            <PkgRow
              key={c.id}
              {...row}
              open={{ onClick: () => !head.on && p.onPick(c), disabled: head.disabled, title: head.title, target: p.pending === c.id }}
              tags={
                <>
                  {c.active && <Pill tone="neutral">{t('manage.tag.desk')}</Pill>}
                  {c.damaged && <Pill tone="warn">{t('manage.tag.damaged')}</Pill>}
                  {failureOf(c) && <Pill tone="warn">{t('manage.tag.unloadable')}</Pill>}
                  {c.damaged && p.onImport && (
                    <Btn size="sm" label={t('manage.reimportOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport?.()}>
                      {t('manage.reimport')}
                    </Btn>
                  )}
                </>
              }
              acts={
                ((!c.damaged && (c.origin ? p.onRebuild : p.onExport)) || p.onRemove) && (
                  <>
                    {!c.damaged && c.origin && p.onRebuild && (
                      <Btn size="sm" label={t('manage.rebuildOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onRebuild?.(c)}>
                        {t('manage.rebuild')}
                      </Btn>
                    )}
                    {!c.damaged && !c.origin && p.onExport && (
                      <Btn size="sm" label={t('manage.exportOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onExport?.(c)}>
                        {t('manage.export')}
                      </Btn>
                    )}
                    {p.onRemove && (
                      <Btn size="sm" label={t('manage.removeOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onRemove?.([c])}>
                        {t('manage.remove')}
                      </Btn>
                    )}
                  </>
                )
              }
            />
          );
        })}
      </ul>
    </section>
  );
}
