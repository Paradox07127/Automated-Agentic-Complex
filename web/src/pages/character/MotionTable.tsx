import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AvatarAction, ImportedMotionEntry } from '../../bridge';
import { Btn, Empty, ErrBar, FilterChips, IconBtn, Pill, SearchField, SecHead, SRow, SRowFoot, SRowFootScope, Switch } from '../../ui';
import { DarkRow, Diamond, FootBar, GameSeg, type DarkRowMark } from '../../ui/game';
import { useCompact } from './compact';
import { motionFormatLabel } from '../../features/character/labels';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import type { MotionLibrary } from '../../features/character/useMotionLibrary';
import styles from './MotionTable.module.css';

export interface MotionRow {
  a: AvatarAction;
  /** Running number across the table. */
  no: string;
}

export interface MotionGroup {
  key: string;
  name: string;
  rows: MotionRow[];
}

export interface MotionTableProps {
  groups: MotionGroup[];
  sel: string;
  /** Scrolled into view once the rows are there: the motion a link landed on. */
  reveal?: string;
  onSel: (id: string) => void;
  offline: boolean;
  /** A switch is running: 改名 and 删除 pause. */
  lock: boolean;
  /** Her imported and generated motions: their rows carry the format tag, 改名 and 删除. */
  library?: MotionLibrary;
  /** 「导入动作…」 at the right end of the tools: opens the import flow. */
  onImport?: () => void;
}

/** Where a motion comes from: her package, an import, or one of hers added from 生成. */
type Source = 'own' | 'imported' | 'generated';
type Filter = 'all' | Source;

const NO_IMPORTS: Record<string, ImportedMotionEntry> = {};

const sourceOf = (e: ImportedMotionEntry | undefined): Source => (e == null ? 'own' : e.format === 'generated' ? 'generated' : 'imported');

interface LineProps {
  a: AvatarAction;
  selected: boolean;
  /** Her package's motion, else the library entry it came from. */
  entry: ImportedMotionEntry | undefined;
  section: string;
  /** Why 改名 and 删除 are off; null when they are not. */
  editOff: string | null;
  compact: boolean;
  onPick: (id: string) => void;
  onEdit: (e: MotionEdit) => void;
}

/** One motion row; memo, so a new selection draws only the rows it changes. */
const Line = memo(function Line({ a, selected, entry, section, editOff, compact, onPick, onEdit }: LineProps) {
  const { t } = useTranslation(['character', 'common']);
  const mark: DarkRowMark = a.playable === false ? 'auto' : 'play';
  const src = sourceOf(entry);
  const off = editOff ?? undefined;
  return (
    <div
      className={styles.r}
      // Dark in either theme, inside the light panel.
      data-theme="dark"
      role="row"
      aria-selected={selected}
      data-motion={a.id}
      data-source={src}
      title={mark === 'auto' ? t('motionTable.noPlay') : undefined}
    >
      <div role="gridcell">
        <DarkRow
          mark={mark}
          compact={compact}
          selected={selected}
          onPress={() => onPick(a.id)}
          title={
            <span className={styles.cells}>
              <span className={styles.nm}>
                <span className={styles.lb} title={a.label}>
                  {a.label}
                </span>
                {a.isNew && <Pill tone="attention">{t('motionTable.new')}</Pill>}
              </span>
              <span className={styles.src}>
                <Pill tone={src === 'own' ? 'neutral' : src === 'imported' ? 'info' : 'accent'}>{entry ? motionFormatLabel(entry.format) : t('motionTable.source.own')}</Pill>
              </span>
              <span className={styles.sec}>{section}</span>
              <span className={styles.media}>
                {a.media?.face && <Pill>{t('motionTable.media.face')}</Pill>}
                {a.media?.camera && <Pill>{t('motionTable.media.camera')}</Pill>}
                {(a.media?.bgm || entry?.hasBgm) && <Pill>{t('motionTable.media.bgm')}</Pill>}
              </span>
              <span className={styles.du}>
                {a.durationS != null ? (
                  <>
                    {a.durationS.toFixed(1)}
                    <small>s</small>
                  </>
                ) : (
                  '—'
                )}
              </span>
            </span>
          }
          end={
            entry ? (
              <span className={styles.edit}>
                <IconBtn icon="g-rename" size="sm" label={t('importPane.rename')} disabled={off != null} {...(off ? { disabledReason: off } : {})} onClick={() => onEdit({ kind: 'rename', id: a.id, title: entry.title })} />
                <IconBtn icon="del" size="sm" label={t('common:actions.delete')} disabled={off != null} {...(off ? { disabledReason: off } : {})} onClick={() => onEdit({ kind: 'remove', id: a.id })} />
              </span>
            ) : (
              <i className={styles.bc} aria-hidden="true" />
            )
          }
        />
      </div>
    </div>
  );
});

/** 动作库：搜索、按来源分段（有导入或生成的动作时）、导入键，然后一行一个动作（▶、名字、来源标、分区、带的表情 / 相机 / 背景音乐、时长）；点行在舞台上预览，导入和生成的行可改名、删除。缺资源的动作不列。 */
export function MotionTable(p: MotionTableProps) {
  const { t } = useTranslation(['character', 'common']);
  const [q, setQ] = useState('');
  const [filterPick, setFilter] = useState<Filter>('all');
  const [dialog, setDialog] = useState<MotionEdit | null>(null);
  // An open 改名 or 删除 belongs to the character it was opened on.
  const [dialogOf, setDialogOf] = useState(p.library?.character);
  if (dialogOf !== p.library?.character) {
    setDialogOf(p.library?.character);
    setDialog(null);
  }
  const listRef = useRef<HTMLDivElement>(null);
  const compact = useCompact();
  const lib = p.library?.byId ?? NO_IMPORTS;
  const all = useMemo(() => p.groups.flatMap((g) => g.rows.filter((r) => !r.a.missing).map((r) => ({ a: r.a, section: g.name }))), [p.groups]);
  const sources = new Set(all.map((r) => sourceOf(lib[r.a.id])));
  // The source filter is there only while something besides her own motions is; it goes back to 全部 for good when its rows are gone.
  if (filterPick !== 'all' && !sources.has(filterPick)) setFilter('all');
  const filter = sources.has(filterPick as Source) ? filterPick : 'all';
  const qq = q.trim().toLowerCase();
  const shown = all.filter((r) => (filter === 'all' || sourceOf(lib[r.a.id]) === filter) && (!qq || r.a.label.toLowerCase().includes(qq)));
  // The rows' callbacks stay the same across renders and call the newest props.
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  });
  const pick = useCallback((id: string) => latest.current.onSel(id), []);
  const edit = useCallback((e: MotionEdit) => setDialog(e), []);
  const any = all.length > 0;
  useEffect(() => {
    if (any && p.reveal) [...(listRef.current?.querySelectorAll<HTMLElement>('[data-motion]') ?? [])].find((e) => e.dataset.motion === p.reveal)?.scrollIntoView({ block: 'center' });
  }, [any, p.reveal]);
  const editOff = p.offline ? t('shared.notRunning') : p.lock ? t('shared.switchLock') : p.library?.busy ? t('importPane.busy') : null;
  const filters: Array<{ value: Filter; label: string }> = [
    { value: 'all', label: t('motionTable.source.all') },
    { value: 'own', label: t('motionTable.source.own') },
    ...(sources.has('imported') ? [{ value: 'imported' as const, label: t('motionTable.source.imported') }] : []),
    ...(sources.has('generated') ? [{ value: 'generated' as const, label: t('motionTable.source.generated') }] : []),
  ];

  return (
    <div className={styles.mt} data-motions="">
      <div className={styles.bar}>
        <span className={styles.q}>
          <SearchField look="capsule" value={q} label={t('motionTable.search')} placeholder={t('motionTable.search')} onChange={setQ} />
        </span>
        {filters.length > 2 && <GameSeg size="row" label={t('motionTable.filter')} options={filters} value={filter} onChange={(v) => setFilter(v as Filter)} />}
        {p.onImport && (
          <span className={styles.imp}>
            <Btn size="sm" icon="upload" onClick={p.onImport}>
              {t('importPane.start')}
            </Btn>
          </span>
        )}
      </div>
      {p.library?.error != null && <ErrBar message={t('importPane.readFailed', { error: p.library.error })} onRetry={p.library.refetch} />}
      <div className={styles.list} ref={listRef} role="grid" aria-label={t('motionTable.all')}>
        {shown.map(({ a, section }) => (
          <Line
            // A row out of view keeps the height it was last drawn at: the compact size draws every row anew.
            key={compact ? `compact ${a.id}` : a.id}
            a={a}
            selected={p.sel === a.id}
            entry={lib[a.id]}
            section={section}
            editOff={editOff}
            compact={compact}
            onPick={pick}
            onEdit={edit}
          />
        ))}
        {any && shown.length === 0 && <Empty size="compact" title={t('motionTable.none.match')} />}
      </div>
      {p.library && dialog && <MotionEditDialog edit={dialog} removeNote={t('importPane.removeNote')} onEdit={setDialog} library={p.library} />}
    </div>
  );
}

export interface MotionSwitchesProps {
  groups: MotionGroup[];
  value: (a: AvatarAction) => boolean;
  /** Ids with an unsaved switch. */
  changed: Record<string, boolean>;
  onToggle: (a: AvatarAction, on: boolean) => void;
  offline: boolean;
  /** A switch is running: input pauses. */
  lock: boolean;
}

/** 动作开关：上面一排分区胶囊跳到那一组；每组一个分组标题和设置行（只有名字和开 / 关，不能关的写「必需」），指向一行时底部说明条写它什么时候做。缺资源的动作不列。 */
export function MotionSwitches(p: MotionSwitchesProps) {
  const { t } = useTranslation(['character', 'common']);
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => p.groups.map((g) => ({ ...g, rows: g.rows.filter((r) => !r.a.missing) })).filter((g) => g.rows.length > 0), [p.groups]);
  // The section chip last jumped to, else the first.
  const [at, setAt] = useState<string | null>(null);
  const here = groups.some((g) => g.key === at) ? at : (groups[0]?.key ?? null);
  const lockReason = p.offline ? t('commit.offline') : p.lock ? t('shared.switchLock') : null;
  const jump = (key: string) => {
    setAt(key);
    const box = listRef.current;
    const el = box?.querySelector<HTMLElement>(`[data-group="${key}"]`);
    if (!box || !el) return;
    if (box.scrollHeight > box.clientHeight) box.scrollTop = el.offsetTop;
    else el.scrollIntoView({ block: 'start' });
  };

  return (
    <SRowFootScope>
      <div className={styles.sw} data-motion-switches="">
        {groups.length > 1 && (
          <div className={styles.chips} data-hscroll="">
            <FilterChips label={t('motionTable.jump')} options={groups.map((g) => ({ value: g.key, label: g.name }))} value={here == null ? [] : [here]} onChange={(v) => v[0] != null && jump(v[0])} />
          </div>
        )}
        <div className={styles.rules} ref={listRef}>
          {groups.map((g) => (
            <section key={g.key} className={styles.grp} data-group={g.key} aria-label={g.name}>
              <SecHead title={g.name} />
              {g.rows.map(({ a }) => {
                const on = p.value(a);
                const why = [a.trigger, a.requiredReason].filter(Boolean).join(' │ ');
                return (
                  <SRow
                    key={a.id}
                    id={`motion-${a.id}`}
                    title={a.label}
                    {...(why ? { desc: why } : {})}
                    marks={
                      a.id in p.changed && (
                        <span className={styles.chg} role="img" title={t('motionTable.unsaved')} aria-label={t('motionTable.unsaved')}>
                          <Diamond tone="yellow" size={8} />
                        </span>
                      )
                    }
                    control={
                      a.requiredReason ? (
                        <span className={styles.req}>
                          <Pill tone="neutral" size="lg">
                            {t('motionTable.required')}
                          </Pill>
                        </span>
                      ) : (
                        <Switch size="row" label={a.label} checked={on} disabled={lockReason != null} {...(lockReason ? { disabledReason: lockReason } : {})} onChange={(v) => p.onToggle(a, v)} />
                      )
                    }
                    data-theme="dark"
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
