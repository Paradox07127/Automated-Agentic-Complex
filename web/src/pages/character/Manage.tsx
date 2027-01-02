import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { CharacterProfile } from '../../domain';
import { ImportRun } from '../../features/character/ImportRun';
import { Btn, CharacterArt, Fraction, Pill } from '../../ui';
import { FormationMark, headState, PickBar, RoundKey } from '../../ui/game';
import { packBusy } from './HeadStrip';
import type { Again } from './PackageImport';
import { sizeText } from '../../domain/components';
import styles from './Manage.module.css';
import { PkgHead, PkgRow } from './PkgRow';
import { OfflineRow, UnloadableRow } from './NameBlock';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import type { Failure } from '../../domain/errorText';

export interface ManageProps {
  roster: CharacterEntry[];
  current: string;
  /** Target of a switch in progress; '' locks every row. */
  pending: string | null;
  offline: boolean;
  /** supervisor.state backoff seconds. */
  backoff: number | null;
  hidden: boolean;
  failure: Failure | null;
  onRestart: () => void;
  onBack: () => void;
  importing: boolean;
  onPick: (c: CharacterProfile) => void;
  onImport: (folder?: boolean) => void;
  picking: 'files' | 'folder' | null;
  onRebuild: (c: CharacterProfile) => void;
  onRebuildAll: (list: Again[]) => void;
  onRemove: (cs: CharacterProfile[]) => void;
  onExport: (c: CharacterProfile) => void;
  run: ImportState | null;
  /** Why the current one's package does not load while she is not running; null when that is not why. */
  unloadable: Failure | null;
}

export const monthDay = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
};

/** The first one besides `id` whose package is readable and was not refused by the renderer. */
const otherThan = (roster: readonly CharacterEntry[], id: string) => roster.find((c) => c.id !== id && !c.damaged && !c.loadFailure);

/** What the packages take on disk, a damaged one counting nothing; null when no size is known. */
function bytesOf(cs: readonly CharacterProfile[]): number | null {
  const known = cs.filter((c) => !c.damaged && c.bytes !== undefined);
  return known.length === 0 ? null : known.reduce((n, c) => n + c.bytes!, 0);
}

/** What uninstalling them frees when their data stays. */
export function freedOf(cs: readonly CharacterProfile[]): number | null {
  const bytes = bytesOf(cs);
  return bytes === null ? null : bytes - cs.reduce((n, c) => n + (c.damaged ? 0 : c.keptBytes ?? 0), 0);
}

/** What of them can be made again: the user's models, those worn as looks too, and outfit mods. */
const againOf = (cs: readonly CharacterEntry[]): Again[] => cs.flatMap((c) => [
  ...(c.origin || c.outdated === 'rebuild' ? [{ character: c.id, name: c.name }] : []),
  ...c.appearances.filter((a) => a.kind === 'imported').map((a) => (a.ownModel ? { character: a.id, name: a.name, look: true } : { character: c.id, appearance: a.id, name: a.name })),
]);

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
  const failureOf = (c: CharacterEntry) => c.damaged ? null : ((c.id === p.current && p.unloadable) || c.loadFailure || null);
  const rebuild = (c: CharacterEntry) => (
    <Btn size="sm" label={t('manage.rebuildOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onRebuild(c)}>
      {t('manage.rebuild')}
    </Btn>
  );
  const cantLoad = p.roster.flatMap((c) => {
    const failure = failureOf(c);
    return failure ? [{ c, failure }] : [];
  });
  const away = otherThan(p.roster, p.current);
  const total = bytesOf(p.roster);
  const freed = freedOf(chosen);
  const again = againOf(chosen);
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
            <Btn ref={multiKey} size="sm" onClick={() => setMulti(true)}>
              {t('manage.multi')}
            </Btn>
            {!getBridge().capabilities.filesOrFolderPicker && (
              <Btn size="sm" disabled={busy != null} disabledReason={busy ?? undefined} loading={p.picking === 'folder'} onClick={() => p.onImport(true)}>
                {t('manage.importFolder')}
              </Btn>
            )}
            <Btn variant="primary" size="sm" icon="plus" disabled={busy != null} disabledReason={busy ?? undefined} loading={p.picking === 'files'} onClick={() => p.onImport()} data-guide="char-import">
              {t('manage.import')}
            </Btn>
          </>
        )}
      </PkgHead>
      {p.offline && p.current !== '' && !cantLoad.some(({ c }) => c.id === p.current) && (
        <div className={styles.off}>
          <OfflineRow backoff={p.backoff} hidden={p.hidden} failure={p.failure} onRestart={p.onRestart} />
        </div>
      )}
      {cantLoad.map(({ c, failure }) => (
        <div key={c.id} className={styles.off}>
          <UnloadableRow
            title={t('name.unloadableOf', { name: c.name })}
            failure={failure}
            busy={busy}
            onReimport={() => p.onImport()}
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
                <Btn
                  size="sm"
                  disabled={again.length === 0 || busy != null}
                  disabledReason={busy ?? t(chosen.length === 0 ? 'manage.pickFirstRebuild' : 'manage.nothingToRebuild')}
                  onClick={() => {
                    leave();
                    p.onRebuildAll(again);
                  }}
                >
                  {again.length > 0 ? t('manage.rebuildPicked', { count: again.length }) : t('manage.rebuild')}
                </Btn>
                <Btn variant="danger" size="sm" disabled={chosen.length === 0 || busy != null} disabledReason={busy ?? t('manage.pickFirst')} onClick={() => p.onRemove(chosen)}>
                  {t('manage.removePicked')}
                </Btn>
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
            mark: head.on ? <FormationMark label={t('manage.tag.current')} /> : undefined,
            name: c.name,
            en: c.en,
            version: c.damaged ? '—' : (c.version ?? ''),
            sub: c.installedAt != null && !c.damaged ? t('manage.installed', { date: monthDay(c.installedAt) }) : undefined,
            own,
            size: c.damaged ? '—' : c.bytes !== undefined ? sizeText(c.bytes) : '',
            bad: c.damaged === true,
          };
          const onDesk = c.active && c.renderEnabled !== false && !p.hidden && !p.offline;
          if (multi) return <PkgRow key={c.id} {...row} tags={onDesk && <Pill tone="neutral">{t('manage.tag.desk')}</Pill>} pick={{ checked: picked.has(c.id), onChange: () => toggle(c.id), label: c.name }} />;
          return (
            <PkgRow
              key={c.id}
              {...row}
              open={{ onClick: () => !head.on && p.onPick(c), disabled: head.disabled, title: head.title, target: p.pending === c.id }}
              tags={
                <>
                  {onDesk && <Pill tone="neutral">{t('manage.tag.desk')}</Pill>}
                  {c.damaged && <Pill tone="warn">{t(c.outdated ? 'manage.tag.outdated' : 'manage.tag.damaged')}</Pill>}
                  {failureOf(c) && <Pill tone="warn">{t('manage.tag.unloadable')}</Pill>}
                  {c.damaged && (c.outdated === 'rebuild' ? rebuild(c) : (
                    <Btn size="sm" label={t('manage.reimportOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onImport()}>
                      {t('manage.reimport')}
                    </Btn>
                  ))}
                </>
              }
              acts={
                <>
                  {!c.damaged && (c.origin ? rebuild(c) : (
                    <Btn size="sm" label={t('manage.exportOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onExport(c)}>
                      {t('manage.export')}
                    </Btn>
                  ))}
                  <Btn size="sm" label={t('manage.removeOf', { name: c.name })} disabled={busy != null} disabledReason={busy ?? undefined} onClick={() => p.onRemove([c])}>
                    {t('manage.remove')}
                  </Btn>
                </>
              }
            />
          );
        })}
      </ul>
    </section>
  );
}
