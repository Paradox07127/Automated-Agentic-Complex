import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AvatarAction, ImportedMotionEntry } from '../../bridge';
import { Btn, FilterChips, Icon, IconBtn, SecHead, Switch } from '../../ui';
import { DarkRow, Diamond, type DarkRowMark } from '../../ui/game';
import { SaveNote } from './Commit';
import { useCompact } from './compact';
import { motionFormatLabel } from '../../features/character/labels';
import { SECTIONS } from './labels';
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
  value: (a: AvatarAction) => boolean;
  /** Ids with an unsaved switch. */
  changed: Record<string, boolean>;
  sel: string;
  /** Scrolled into view once the rows are there: the motion a link landed on. */
  reveal?: string;
  onSel: (id: string) => void;
  onToggle: (a: AvatarAction, on: boolean) => void;
  /** Today's plays by motion id; null where nobody counts them. */
  hours: Record<string, number[]> | null;
  offline: boolean;
  /** A switch is running: input pauses. */
  lock: boolean;
  sparse: boolean;
  saving: boolean;
  onUndo: () => void;
  onSave: () => void;
  /** The page already has a fixed save bar. */
  externalCommit?: boolean;
  /** Imported motions by action id: their rows carry the format tag. */
  imported?: Record<string, ImportedMotionEntry>;
  /** 开发者模式: the whole table; else each present motion's name, ▶ and switch only. */
  dev: boolean;
  /** 「导入动作…」 at the right end of the tools over the rows: opens the 导入 pane. */
  onImport?: () => void;
}

const NO_IMPORTS: Record<string, ImportedMotionEntry> = {};
const sum = (v: number[] | undefined) => (v ?? []).reduce((a, b) => a + b, 0);

function Lock() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
      <rect x="3" y="7" width="10" height="7" fill="currentColor" />
      <path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

interface LineProps {
  a: AvatarAction;
  dev: boolean;
  selected: boolean;
  checked: boolean;
  /** An unsaved switch. */
  changed: boolean;
  /** Today's plays; null where nobody counts them. */
  count: number | null;
  /** The imported motion's format tag. */
  format: string | null;
  lockReason: string | null;
  compact: boolean;
  onPick: (id: string) => void;
  onToggle: (a: AvatarAction, on: boolean) => void;
}

/** One motion row; memo, so a new selection or switch draws only the rows it changes. */
const Line = memo(function Line({ a, dev, selected, checked, changed, count, format, lockReason, compact, onPick, onToggle }: LineProps) {
  const { t } = useTranslation('character');
  const mark: DarkRowMark = dev && a.missing ? 'missing' : a.playable === false ? 'auto' : 'play';
  // A motion she cannot go without has no switch, only the switch's room: why is the row's tip.
  const sw = a.requiredReason ? (
    <span className={styles.fixed} aria-hidden="true" />
  ) : (
    <Switch size="compact" label={a.label} checked={checked} disabled={lockReason != null} disabledReason={lockReason ?? undefined} onChange={(on) => onToggle(a, on)} />
  );
  return (
    <div
      className={styles.r}
      // Dark in either theme, inside the light panel.
      data-theme="dark"
      role="row"
      aria-selected={selected}
      data-motion={a.id}
      data-miss={a.missing || undefined}
      data-off={(!checked && !a.missing) || undefined}
      title={a.requiredReason || (dev && mark === 'auto' ? t('motionTable.noPlay') : undefined)}
    >
      <div role="gridcell">
        <DarkRow
          mark={mark}
          compact={compact}
          selected={selected}
          onPress={() => onPick(a.id)}
          title={
            dev ? (
              <span className={styles.cells}>
                <span className={styles.one}>
                  <span className={styles.nm}>
                    <span className={styles.lb} title={a.label}>
                      {a.label}
                    </span>
                    {a.isNew && <span className={styles.new}>{t('motionTable.new')}</span>}
                    {format != null && <span className={styles.fmt}>{format}</span>}
                    {a.media?.bgm && <span className={styles.media}>BGM</span>}
                    {a.media?.face && <span className={styles.media}>{t('motionTable.media.face')}</span>}
                    {a.media?.camera && <span className={styles.media}>{t('motionTable.media.camera')}</span>}
                    {changed && (
                      <span className={styles.chg} role="img" title={t('motionTable.unsaved')} aria-label={t('motionTable.unsaved')}>
                        <Diamond tone="yellow" size={8} />
                      </span>
                    )}
                  </span>
                  {(a.missing || a.trigger) && (
                    <span className={styles.tr} title={a.missing ? (a.missingReason ?? undefined) : undefined}>
                      {a.missing ? t('motionTable.missing') : a.trigger}
                    </span>
                  )}
                </span>
                <i className={styles.bc} aria-hidden="true" />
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
                {count != null && (
                  <span className={styles.ct} title={t('motionTable.playsToday')} data-zero={count === 0 || undefined}>
                    {a.missing ? '' : count}
                  </span>
                )}
              </span>
            ) : (
              <span className={styles.one}>
                <span className={styles.lb} title={a.label}>
                  {a.label}
                </span>
                {a.trigger && <span className={styles.tr}>{a.trigger}</span>}
              </span>
            )
          }
          end={
            dev ? (
              <span className={styles.end}>
                <span className={styles.req}>
                  {a.requiredReason && (
                    <span className={styles.tag} title={a.requiredReason}>
                      <Lock />
                      <span className={styles.tagT}>{t('motionTable.required')}</span>
                    </span>
                  )}
                </span>
                {sw}
              </span>
            ) : (
              <>
                <i className={styles.bc} aria-hidden="true" />
                {sw}
              </>
            )
          }
        />
      </div>
    </div>
  );
});

/** 动作表：搜索和两个筛选、分区跳转条、列头，然后按分区的深色行（吸顶组头，分区说明在 ⓘ 里）；点行在舞台上预览，开关整组提交。不在开发者模式时只有分区组头和各行的名字、触发、▶、开关（缺资源的行不列）。 */
export function MotionTable(p: MotionTableProps) {
  const { t } = useTranslation(['character', 'common']);
  const [q, setQ] = useState('');
  const [onlyMiss, setOnlyMiss] = useState(false);
  const [onlyImpOn, setOnlyImp] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const compact = useCompact();
  // The section tab last jumped to, else the selected motion's.
  const [at, setAt] = useState<string | null>(null);
  const qq = q.trim();
  const all = useMemo(() => p.groups.flatMap((g) => g.rows), [p.groups]);
  const missN = all.filter((r) => r.a.missing).length;
  const imported = p.imported ?? NO_IMPORTS;
  const impN = all.filter((r) => r.a.id in imported).length;
  // The rows' callbacks stay the same across renders and call the newest props.
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  });
  // Off by itself once the last imported row is gone, and stays off when one comes again.
  if (onlyImpOn && impN === 0) setOnlyImp(false);
  const onlyImp = onlyImpOn && impN > 0;
  const n = Object.keys(p.changed).length;
  const here = at ?? p.groups.find((g) => g.rows.some((r) => r.a.id === p.sel))?.key ?? p.groups[0]?.key;
  const pick = useCallback((id: string) => {
    setAt(null);
    latest.current.onSel(id);
  }, []);
  const toggle = useCallback((a: AvatarAction, on: boolean) => latest.current.onToggle(a, on), []);
  const shown = all.length > 0;
  useEffect(() => {
    if (shown && p.reveal) [...(listRef.current?.querySelectorAll<HTMLElement>('[data-motion]') ?? [])].find((e) => e.dataset.motion === p.reveal)?.scrollIntoView({ block: 'center' });
  }, [shown, p.reveal]);
  const jump = (key: string) => {
    setAt(key);
    const box = listRef.current;
    const el = box?.querySelector<HTMLElement>(`[data-group="${key}"]`);
    if (!box || !el) return;
    if (box.scrollHeight > box.clientHeight) box.scrollTop = el.offsetTop;
    else el.scrollIntoView({ block: 'start' });
  };

  const row = ({ a }: MotionRow) => {
    const imp = imported[a.id];
    return (
      <Line
        // A row out of view keeps the height it was last drawn at: the compact size draws every row anew.
        key={compact ? `compact ${a.id}` : a.id}
        a={a}
        dev={p.dev}
        selected={p.sel === a.id}
        checked={p.value(a)}
        changed={a.id in p.changed}
        count={p.hours ? sum(p.hours[a.id]) : null}
        format={imp ? motionFormatLabel(imp.format) : null}
        lockReason={(p.offline ? t('commit.offline') : p.lock ? t('shared.switchLock') : a.missing ? t('motionTable.missing') : a.requiredReason) ?? null}
        compact={compact}
        onPick={pick}
        onToggle={toggle}
      />
    );
  };

  const importKey = p.onImport && (
    <Btn variant="primary" icon="upload" onClick={p.onImport}>
      {t('importPane.start')}
    </Btn>
  );

  if (!p.dev) {
    // 导入动作… at the right end of the first section's head; without one, on its own line.
    const first = p.groups.find((g) => g.rows.some((x) => !x.a.missing))?.key;
    return (
      <div className={styles.mt} data-motions="">
        {importKey && first == null && <div className={styles.bar}>{importKey}</div>}
        <div className={styles.list} ref={listRef} role="grid" aria-label={t('motionTable.all')}>
          {p.groups.map((g) => {
            const present = g.rows.filter((x) => !x.a.missing);
            return (
              present.length > 0 && (
                <div key={g.key} className={styles.grp} data-group={g.key} role="rowgroup">
                  <div className={styles.gh}>
                    <SecHead title={g.name} {...(g.key === first && importKey ? { right: importKey } : {})} />
                  </div>
                  {present.map(row)}
                </div>
              )
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.mt} data-count={p.hours ? '' : undefined} data-motions="">
      <div className={styles.bar}>
        <span className={styles.q}>
          <span className={styles.qi} aria-hidden="true">
            <Icon name="search" size={14} />
          </span>
          <input
            className={styles.qin}
            value={q}
            placeholder={t('motionTable.search')}
            aria-label={t('motionTable.search')}
            onChange={(e) => setQ(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q) setQ('');
            }}
          />
          {q && (
            <span className={styles.qx}>
              <IconBtn icon="close" label={t('motionTable.clearSearch')} size="sm" onClick={() => setQ('')} />
            </span>
          )}
        </span>
        <FilterChips
          label={t('motionTable.filter')}
          multiple
          options={[{ value: 'miss', label: t('motionTable.onlyMissing'), count: missN }, ...(impN > 0 ? [{ value: 'imp', label: t('motionTable.onlyImported'), count: impN }] : [])]}
          value={[...(onlyMiss ? ['miss'] : []), ...(onlyImp ? ['imp'] : [])]}
          onChange={(v) => {
            setOnlyMiss(v.includes('miss'));
            setOnlyImp(v.includes('imp'));
          }}
        />
        {importKey && <span className={styles.imp}>{importKey}</span>}
      </div>
      <span className={styles.jump} role="group" aria-label={t('motionTable.jump')} data-hscroll="">
        {p.groups.map((g) => (
          <button key={g.key} type="button" aria-label={t('motionTable.jumpTo', { name: g.name })} aria-current={g.key === here || undefined} onClick={() => jump(g.key)}>
            {g.name}
          </button>
        ))}
      </span>
      <div className={styles.cols} aria-hidden="true">
        <span className={styles.cells}>
          <span>{t('motionTable.col.name')}</span>
          <span />
          <span className={styles.duH}>{t('motionTable.col.length')}</span>
          {p.hours && <span className={styles.ctH}>{t('motionTable.col.today')}</span>}
        </span>
        <span className={styles.colsEnd}>{t('motionTable.col.switch')}</span>
      </div>
      <div className={styles.list} ref={listRef} role="grid" aria-label={t('motionTable.all')}>
        {p.groups.map((g) => {
          const shown = g.rows.filter((x) => (!onlyMiss || x.a.missing) && (!onlyImp || x.a.id in imported) && (!qq || `${x.a.label}${x.a.trigger ?? ''}`.includes(qq)));
          return (
            <div key={g.key} className={styles.grp} data-group={g.key} role="rowgroup">
              <div className={styles.gh}>
                <SecHead title={g.name} {...(SECTIONS[g.key] ? { info: SECTIONS[g.key]?.note } : {})} />
              </div>
              {shown.map(row)}
              {shown.length === 0 && <div className={styles.none}>{onlyMiss ? t('motionTable.none.missing') : onlyImp ? t('motionTable.none.imported') : t('motionTable.none.match')}</div>}
            </div>
          );
        })}
      </div>
      {!p.externalCommit && (
        <div className={styles.save}>
          <SaveNote offline={p.offline} n={n} />
          {!p.offline && n > 0 && (
            <>
              <span className={styles.sp} />
              <Btn variant="text" onClick={p.onUndo}>
                {t('common:actions.undo')}
              </Btn>
              <Btn variant="primary" loading={p.saving} onClick={p.onSave}>
                {t('common:actions.save')}
              </Btn>
            </>
          )}
        </div>
      )}
    </div>
  );
}
