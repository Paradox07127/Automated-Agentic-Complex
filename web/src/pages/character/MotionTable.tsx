import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { AvatarAction, ImportedMotionEntry } from '../../bridge';
import { keyText } from '../../bridge/platformText';
import { Btn, Empty, Chips, Pill, SearchField, SecHead, SRow, SRowFoot, SRowFootScope, Switch } from '../../ui';
import { DarkRow, FootBar, GameSeg, PickBar, PickBox } from '../../ui/game';
import { useCompact } from './compact';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import { motionWarnings } from '../../features/character/labels';
import type { MotionLibrary } from '../../features/character/useMotionLibrary';
import styles from './MotionTable.module.css';

interface MotionRow {
  a: AvatarAction;
  no: number;
}

export interface MotionGroup {
  key: string;
  name: string;
  rows: MotionRow[];
}

interface MotionTableProps {
  groups: MotionGroup[];
  sel: string;
  reveal?: string | undefined;
  onSel: (id: string) => void;
  offline: boolean;
  lock: boolean;
  library: MotionLibrary;
  onImport: () => void;
  onRemove: (ids: string[]) => void;
}

type Source = 'own' | 'imported' | 'generated';
type Filter = 'all' | Source;

const TONE = { own: 'neutral', imported: 'info', generated: 'made' } as const;

const sourceOf = (e: ImportedMotionEntry | undefined): Source => (e == null ? 'own' : e.format === 'generated' ? 'generated' : 'imported');

interface LineProps {
  a: AvatarAction;
  selected: boolean;
  src: Source;
  warnings: readonly string[] | undefined;
  section: string;
  compact: boolean;
  multi: boolean;
  onPick: (id: string) => void;
}

/** One motion row; memo, so a new selection draws only the rows it changes. */
const Line = memo(function Line({ a, selected, src, warnings, section, compact, multi, onPick }: LineProps) {
  const { t } = useTranslation('character');
  const notes = warnings?.length ? motionWarnings(warnings) : null;
  const noted = notes && t('look.warnings', { count: notes.length });
  const locked = multi && src === 'own';
  const len = a.durationS != null ? t('motionTable.len', { s: a.durationS.toFixed(1) }) : t('motionTable.lasting');
  const chips = compact
    ? undefined
    : (['face', 'bgm'] as const).filter((k) => a.media?.[k]).map((k) => ({ label: t(`motionTable.media.${k}`) }));
  return (
    <div className={styles.r} data-theme="dark" role="row" aria-selected={selected} aria-disabled={locked || undefined} title={locked ? t('motionTable.ownLocked') : undefined} data-motion={a.id} data-source={src} data-locked={locked || undefined}>
      <div role="gridcell">
        <DarkRow
          kind="motion"
          compact={compact}
          selected={selected}
          lead={multi ? <PickBox picked={selected} locked={locked} /> : undefined}
          onPress={locked ? undefined : () => onPick(a.id)}
          title={<span title={a.label}>{a.label}</span>}
          tag={<Pill tone={TONE[src]}>{t(`motionTable.source.${src}`)}</Pill>}
          label={
            notes && (
              <span role="img" title={notes.join('\n')} aria-label={`${noted} ${notes.join(' ')}`}>
                <Pill tone="warn">{compact ? `▲ ${notes.length}` : noted}</Pill>
              </span>
            )
          }
          meta={compact ? undefined : <span title={section}>{section}</span>}
          chips={chips}
          len={len}
        />
      </div>
    </div>
  );
});

export function MotionTable(p: MotionTableProps) {
  const { t, i18n } = useTranslation(['character', 'common']);
  const [q, setQ] = useState('');
  const [filterPick, setFilter] = useState<Filter>('all');
  const [multi, setMulti] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<MotionEdit | null>(null);
  // An open 改名 and the picks belong to the character they were made on.
  const [dialogOf, setDialogOf] = useState(p.library.character);
  if (dialogOf !== p.library.character) {
    setDialogOf(p.library.character);
    setDialog(null);
    setMulti(false);
    setPicked(new Set());
  }
  const listRef = useRef<HTMLDivElement>(null);
  const compact = useCompact();
  const lib = p.library.byId;
  const all = useMemo(
    () =>
      p.groups
        .flatMap((g) => g.rows.filter((r) => !r.a.missing && r.a.playable !== false).map((r) => ({ a: r.a, section: g.name, no: r.no, src: sourceOf(lib[r.a.id]) })))
        .sort((x, y) => x.no - y.no),
    [p.groups, lib],
  );
  const sources = new Set(all.map((r) => r.src));
  if (filterPick !== 'all' && !sources.has(filterPick)) setFilter('all');
  const filter = sources.has(filterPick as Source) ? filterPick : 'all';
  const qq = q.trim().toLowerCase();
  const shown = all.filter((r) => (filter === 'all' || r.src === filter) && (!qq || r.a.label.toLowerCase().includes(qq)));
  const removable = all.some((r) => r.src !== 'own');
  // Only rows on screen are picked or deleted: picks a search or filter hides fall away like deleted ones.
  const visible = shown.filter((r) => r.src !== 'own').map((r) => r.a.id);
  const chosen = visible.filter((id) => picked.has(id));
  if (multi && !removable) setMulti(false);
  // The rows' callbacks stay the same across renders and call the newest props.
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  });
  const pick = useCallback((id: string) => latest.current.onSel(id), []);
  const toggle = useCallback((id: string) => setPicked((s) => new Set(s.has(id) ? [...s].filter((x) => x !== id) : [...s, id])), []);
  const any = all.length > 0;
  useEffect(() => {
    if (any && p.reveal) [...(listRef.current?.querySelectorAll<HTMLElement>('[data-motion]') ?? [])].find((e) => e.dataset.motion === p.reveal)?.scrollIntoView({ block: 'center' });
  }, [any, p.reveal]);
  const off = p.offline ? t('shared.notRunning') : p.lock ? t('shared.switchLock') : p.library.busy ? t('importPane.busy') : undefined;
  const filters = (['all', 'own', 'imported', 'generated'] as const).filter((v) => v === 'all' || v === 'own' || sources.has(v)).map((v) => ({ value: v, label: t(`motionTable.source.${v}`) }));
  const leave = () => {
    setMulti(false);
    setPicked(new Set());
  };
  const one = chosen.length === 1 ? lib[chosen[0]!] : undefined;

  return (
    <div className={styles.mt} data-motions="">
      {multi ? (
        <div className={styles.multi}>
          <PickBar
            label={t('motionTable.multi')}
            count={<Trans t={t} i18nKey="motionTable.picked" count={chosen.length} components={{ b: <b /> }} />}
            actions={
              <>
                <Btn variant="text" size="sm" onClick={() => setPicked(new Set(visible))}>
                  {t('motionTable.pickAll')}
                </Btn>
                <Btn variant="text" size="sm" onClick={leave}>
                  {t('motionTable.pickNone')}
                </Btn>
                {one && (
                  <Btn size="sm" disabled={off != null} disabledReason={off} onClick={() => setDialog({ kind: 'rename', id: one.id, title: one.title })}>
                    {t('importPane.rename')}
                  </Btn>
                )}
                <Btn variant="danger" size="sm" disabled={off != null || chosen.length === 0} disabledReason={off ?? t('motionTable.pickFirst')} onClick={() => p.onRemove(chosen)}>
                  {t('motionTable.removePicked')}
                </Btn>
              </>
            }
          />
        </div>
      ) : (
        <div className={styles.bar}>
          <span className={styles.q}>
            <SearchField value={q} label={t('motionTable.search')} placeholder={t('motionTable.search')} shortcut={keyText('⌘F')} onChange={setQ} />
          </span>
          {filters.length > 2 && (
            // The board's 61 px a segment holds the Chinese names; other languages size the segments to their longest name.
            <GameSeg label={t('motionTable.filter')} width={i18n.resolvedLanguage?.startsWith('zh') ? 61 * filters.length : 'auto'} options={filters} value={filter} onChange={(v) => setFilter(v as Filter)} />
          )}
          {removable && (
            <Btn size="sm" onClick={() => setMulti(true)}>
              {t('motionTable.multi')}
            </Btn>
          )}
          <Btn size="sm" icon="plus" onClick={p.onImport}>
            {t('motionTable.import')}
          </Btn>
        </div>
      )}
      <div className={styles.list} ref={listRef} role="grid" aria-label={t('motionTable.all')} aria-multiselectable={multi || undefined}>
        {shown.map(({ a, section, src }) => (
          <Line
            // A row out of view keeps the height it was last drawn at: the compact size draws every row anew.
            key={compact ? `compact ${a.id}` : a.id}
            a={a}
            selected={multi ? picked.has(a.id) : p.sel === a.id}
            src={src}
            warnings={lib[a.id]?.warnings}
            section={section}
            compact={compact}
            multi={multi}
            onPick={multi ? toggle : pick}
          />
        ))}
        {any && shown.length === 0 && <Empty size="compact" title={t('motionTable.none.match')} />}
      </div>
      {dialog && <MotionEditDialog edit={dialog} removeNote={t('importPane.removeNote')} onEdit={setDialog} library={p.library} />}
    </div>
  );
}

interface MotionSwitchesProps {
  groups: MotionGroup[];
  value: (a: AvatarAction) => boolean;
  /** The switch whose last flip was not taken, and why. */
  refused: { id: string; text: string } | null;
  onToggle: (a: AvatarAction, on: boolean) => void;
  offline: boolean;
  lock: boolean;
  sel?: string | undefined;
}

export function MotionSwitches(p: MotionSwitchesProps) {
  const { t } = useTranslation(['character', 'common']);
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => p.groups.map((g) => ({ ...g, rows: g.rows.filter((r) => !r.a.missing) })).filter((g) => g.rows.length > 0), [p.groups]);
  const [at, setAt] = useState<string | null>(null);
  const here = groups.some((g) => g.key === at) ? at : (groups[0]?.key ?? null);
  const lockReason = p.offline ? t('commit.offline') : p.lock ? t('shared.switchLock') : undefined;
  const jump = (key: string) => {
    setAt(key);
    const box = listRef.current;
    const el = box?.querySelector<HTMLElement>(`[data-group="${key}"]`);
    if (!box || !el) return;
    if (box.scrollHeight > box.clientHeight) box.scrollTop = el.offsetTop;
    else el.scrollIntoView({ block: 'start' });
  };
  const any = groups.length > 0;
  useEffect(() => {
    if (any && p.sel) listRef.current?.querySelector(`[data-motion-switch="${CSS.escape(p.sel)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [any, p.sel]);

  return (
    <SRowFootScope>
      <div className={styles.sw} data-motion-switches="">
        {groups.length > 1 && (
          <div className={styles.chips}>
            <Chips label={t('motionTable.jump')} options={groups.map((g) => ({ value: g.key, label: g.name }))} value={here} onPick={jump} />
          </div>
        )}
        <div className={styles.rules} ref={listRef}>
          {groups.map((g) => (
            <section key={g.key} className={styles.grp} data-group={g.key} aria-label={g.name}>
              <SecHead title={g.name} />
              {g.rows.map(({ a }) => {
                const on = p.value(a);
                // The package keeps these two lines in Chinese (import_vmd.py, motion_import), whatever the interface language.
                const format = /^导入 (.+) · 手动播放$/.exec(a.trigger ?? '')?.[1];
                const trigger = format ? t('motionTable.importedTrigger', { format }) : /^生成 · 手动播放$/.test(a.trigger ?? '') ? t('motionTable.generatedTrigger') : a.trigger;
                const why = [trigger, a.requiredReason].filter(Boolean).join(' │ ');
                const refused = p.refused?.id === a.id && p.refused.text;
                return (
                  <SRow
                    key={a.id}
                    id={`motion-${a.id}`}
                    title={a.label}
                    desc={refused || why || undefined}
                    descTone={refused ? 'bad' : undefined}
                    data-keep-description={!!refused || undefined}
                    selected={p.sel === a.id}
                    control={
                      a.requiredReason ? (
                        <span className={styles.req} data-stub="ReqMark" tabIndex={0}>
                          {t('motionTable.required')}
                        </span>
                      ) : (
                        <Switch label={a.label} checked={on} disabled={lockReason != null} disabledReason={lockReason} onChange={(v) => p.onToggle(a, v)} />
                      )
                    }
                    tone="dark"
                    data-motion-switch={a.id}
                    data-off={!on || undefined}
                  />
                );
              })}
            </section>
          ))}
        </div>
        <FootBar label={t('motionTable.when')} hint={<SRowFoot />} />
      </div>
    </SRowFootScope>
  );
}
