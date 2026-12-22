import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { AvatarAction, ImportedMotionEntry } from '../../bridge';
import { Btn, Empty, ErrBar, Pill, SearchField, SecHead, SRow, SRowFoot, SRowFootScope, Switch } from '../../ui';
import { DarkRow, Diamond, FootBar, GameSeg, JumpChips, PickBar, PickBox, ReqMark } from '../../ui/game';
import { useCompact } from './compact';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import type { MotionLibrary } from '../../features/character/useMotionLibrary';
import styles from './MotionTable.module.css';

interface MotionRow {
  a: AvatarAction;
  /** Its place in the host's list, from 01: the 动作库 lists in this order. */
  no: string;
}

export interface MotionGroup {
  key: string;
  name: string;
  rows: MotionRow[];
}

interface MotionTableProps {
  groups: MotionGroup[];
  sel: string;
  /** Scrolled into view once the rows are there: the motion a link landed on. */
  reveal?: string;
  onSel: (id: string) => void;
  offline: boolean;
  /** A switch is running: 改名 and 删除 pause. */
  lock: boolean;
  /** Her imported and generated motions: their source tag, and 多选 can pick them to rename or delete. */
  library?: MotionLibrary;
  /** 「导入…」 in the tools: opens the import flow. */
  onImport?: () => void;
  /** 「删除所选」: the page confirms, then removes them one after another. */
  onRemove?: (ids: string[]) => void;
}

/** Where a motion comes from: her package, an import, or one of hers added from 生成. */
type Source = 'own' | 'imported' | 'generated';
type Filter = 'all' | Source;

const NO_IMPORTS: Record<string, ImportedMotionEntry> = {};
const TONE = { own: 'neutral', imported: 'info', generated: 'made' } as const;

const sourceOf = (e: ImportedMotionEntry | undefined): Source => (e == null ? 'own' : e.format === 'generated' ? 'generated' : 'imported');

interface LineProps {
  a: AvatarAction;
  selected: boolean;
  src: Source;
  section: string;
  compact: boolean;
  /** 多选: the tick box in the lead; her own motions cannot be picked. */
  multi: boolean;
  onPick: (id: string) => void;
}

/** One motion row; memo, so a new selection draws only the rows it changes. */
const Line = memo(function Line({ a, selected, src, section, compact, multi, onPick }: LineProps) {
  const { t } = useTranslation('character');
  const locked = multi && src === 'own';
  const len = a.durationS != null ? t('motionTable.len', { s: a.durationS.toFixed(1) }) : t('motionTable.lasting');
  const chips = compact
    ? undefined
    : [
        ...(a.media?.face ? [{ label: t('motionTable.media.face') }] : []),
        ...(a.media?.camera ? [{ label: t('motionTable.media.camera') }] : []),
        ...(a.media?.bgm ? [{ label: t('motionTable.media.bgm') }] : []),
      ];
  return (
    // Dark in either theme, inside the light panel.
    <div className={styles.r} data-theme="dark" role="row" aria-selected={selected} aria-disabled={locked || undefined} title={locked ? t('motionTable.ownLocked') : undefined} data-motion={a.id} data-source={src} data-locked={locked || undefined}>
      <div role="gridcell">
        <DarkRow
          kind="motion"
          compact={compact}
          selected={selected}
          {...(multi ? { lead: <PickBox picked={selected} locked={locked} /> } : {})}
          {...(locked ? {} : { onPress: () => onPick(a.id) })}
          // A name past the column ends in an ellipsis; the whole of it is the tooltip.
          title={<span title={a.label}>{a.label}</span>}
          tag={<Pill tone={TONE[src]}>{t(`motionTable.source.${src}`)}</Pill>}
          {...(compact ? {} : { meta: <span title={section}>{section}</span> })}
          {...(chips ? { chips } : {})}
          len={len}
        />
      </div>
    </div>
  );
});

/** 动作库：搜索、按来源分段、多选、导入，然后一行一个能试的动作（▶、名字、来源标、分区、带的表情 / 相机 / 背景音乐、时长），按角色给的顺序；点行在舞台上预览。
 *  多选把左格换成勾选框，上面换成已选条：导入的和角色做的能勾（删除、单个时改名），自带的勾不上。缺资源和不能单独播的动作不列。 */
export function MotionTable(p: MotionTableProps) {
  const { t, i18n } = useTranslation(['character', 'common']);
  const [q, setQ] = useState('');
  const [filterPick, setFilter] = useState<Filter>('all');
  const [multi, setMulti] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<MotionEdit | null>(null);
  // An open 改名 and the picks belong to the character they were made on.
  const [dialogOf, setDialogOf] = useState(p.library?.character);
  if (dialogOf !== p.library?.character) {
    setDialogOf(p.library?.character);
    setDialog(null);
    setMulti(false);
    setPicked(new Set());
  }
  const listRef = useRef<HTMLDivElement>(null);
  const compact = useCompact();
  const lib = p.library?.byId ?? NO_IMPORTS;
  const all = useMemo(
    () =>
      p.groups
        .flatMap((g) => g.rows.filter((r) => !r.a.missing && r.a.playable !== false).map((r) => ({ a: r.a, section: g.name, no: r.no })))
        .sort((x, y) => Number(x.no) - Number(y.no)),
    [p.groups],
  );
  const sources = new Set(all.map((r) => sourceOf(lib[r.a.id])));
  // The source filter is there only while something besides her own motions is; it goes back to 全部 for good when its rows are gone.
  if (filterPick !== 'all' && !sources.has(filterPick)) setFilter('all');
  const filter = sources.has(filterPick as Source) ? filterPick : 'all';
  const qq = q.trim().toLowerCase();
  const shown = all.filter((r) => (filter === 'all' || sourceOf(lib[r.a.id]) === filter) && (!qq || r.a.label.toLowerCase().includes(qq)));
  const removable = all.filter((r) => sourceOf(lib[r.a.id]) !== 'own').map((r) => r.a.id);
  // Only rows on screen are picked or deleted: picks a search or filter hides fall away like deleted ones.
  const visible = shown.filter((r) => sourceOf(lib[r.a.id]) !== 'own').map((r) => r.a.id);
  const chosen = visible.filter((id) => picked.has(id));
  if (multi && removable.length === 0) setMulti(false);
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
  const editOff = p.offline ? t('shared.notRunning') : p.lock ? t('shared.switchLock') : p.library?.busy ? t('importPane.busy') : null;
  const filters: Array<{ value: Filter; label: string }> = [
    { value: 'all', label: t('motionTable.source.all') },
    { value: 'own', label: t('motionTable.source.own') },
    ...(sources.has('imported') ? [{ value: 'imported' as const, label: t('motionTable.source.imported') }] : []),
    ...(sources.has('generated') ? [{ value: 'generated' as const, label: t('motionTable.source.generated') }] : []),
  ];
  const leave = () => {
    setMulti(false);
    setPicked(new Set());
  };
  const one = chosen.length === 1 ? lib[chosen[0]!] : undefined;
  const off = editOff ?? undefined;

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
                  <Btn size="sm" disabled={off != null} {...(off ? { disabledReason: off } : {})} onClick={() => setDialog({ kind: 'rename', id: one.id, title: one.title })}>
                    {t('importPane.rename')}
                  </Btn>
                )}
                {p.onRemove && (
                  <Btn
                    variant="danger"
                    size="sm"
                    disabled={off != null || chosen.length === 0}
                    disabledReason={off ?? t('motionTable.pickFirst')}
                    onClick={() => {
                      p.onRemove?.(chosen);
                      leave();
                    }}
                  >
                    {t('motionTable.removePicked')}
                  </Btn>
                )}
              </>
            }
          />
        </div>
      ) : (
        <div className={styles.bar}>
          <span className={styles.q}>
            <SearchField look="capsule" value={q} label={t('motionTable.search')} placeholder={t('motionTable.search')} onChange={setQ} />
          </span>
          {filters.length > 2 && (
            // The board's 61 px a segment holds the Chinese names; other languages size the segments to their longest name.
            <GameSeg label={t('motionTable.filter')} width={i18n.resolvedLanguage?.startsWith('zh') ? 61 * filters.length : 'auto'} options={filters} value={filter} onChange={(v) => setFilter(v as Filter)} />
          )}
          {removable.length > 0 && (
            <Btn size="sm" onClick={() => setMulti(true)}>
              {t('motionTable.multi')}
            </Btn>
          )}
          {p.onImport && (
            <Btn size="sm" icon="plus" onClick={p.onImport}>
              {t('motionTable.import')}
            </Btn>
          )}
        </div>
      )}
      {p.library?.error != null && <ErrBar message={t('importPane.readFailed', { error: p.library.error })} onRetry={p.library.refetch} />}
      <div className={styles.list} ref={listRef} role="grid" aria-label={t('motionTable.all')} aria-multiselectable={multi || undefined}>
        {shown.map(({ a, section }) => (
          <Line
            // A row out of view keeps the height it was last drawn at: the compact size draws every row anew.
            key={compact ? `compact ${a.id}` : a.id}
            a={a}
            selected={multi ? picked.has(a.id) : p.sel === a.id}
            src={sourceOf(lib[a.id])}
            section={section}
            compact={compact}
            multi={multi}
            onPick={multi ? toggle : pick}
          />
        ))}
        {any && shown.length === 0 && <Empty size="compact" title={t('motionTable.none.match')} />}
      </div>
      {p.library && dialog && <MotionEditDialog edit={dialog} removeNote={t('importPane.removeNote')} onEdit={setDialog} library={p.library} />}
    </div>
  );
}

interface MotionSwitchesProps {
  groups: MotionGroup[];
  value: (a: AvatarAction) => boolean;
  /** Ids with an unsaved switch. */
  changed: Record<string, boolean>;
  onToggle: (a: AvatarAction, on: boolean) => void;
  offline: boolean;
  /** A switch is running: input pauses. */
  lock: boolean;
  /** The motion a link landed on (`?row=`): its row is selected, scrolled to, and the foot line tells when it plays. */
  sel?: string | undefined;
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
  const any = groups.length > 0;
  useEffect(() => {
    if (any && p.sel) listRef.current?.querySelector(`[data-motion-switch="${CSS.escape(p.sel)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [any, p.sel]);

  return (
    <SRowFootScope>
      <div className={styles.sw} data-motion-switches="">
        {groups.length > 1 && (
          <div className={styles.chips}>
            <JumpChips label={t('motionTable.jump')} options={groups.map((g) => ({ value: g.key, label: g.name }))} value={here} onPick={jump} />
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
                    selected={p.sel === a.id}
                    marks={
                      a.id in p.changed && (
                        <span className={styles.chg} role="img" title={t('motionTable.unsaved')} aria-label={t('motionTable.unsaved')}>
                          <Diamond tone="yellow" size={8} />
                        </span>
                      )
                    }
                    control={
                      a.requiredReason ? (
                        <ReqMark>{t('motionTable.required')}</ReqMark>
                      ) : (
                        <Switch label={a.label} checked={on} disabled={lockReason != null} {...(lockReason ? { disabledReason: lockReason } : {})} onChange={(v) => p.onToggle(a, v)} />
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
