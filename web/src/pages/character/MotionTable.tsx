import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AvatarAction, ImportedMotionEntry } from '../../bridge';
import { Btn, FilterChips, Icon, IconBtn, Switch } from '../../ui';
import { DarkRow, Diamond, MicroLabel, TitleBar, type DarkRowMark } from '../../ui/game';
import { SaveNote } from './Commit';
import { useCompact } from './compact';
import { motionFormatLabel, SECTIONS } from '../../features/character/labels';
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
const NO_PLAY = '由行为触发 │ 不支持单独预览';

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
  const mark: DarkRowMark = dev && a.missing ? 'missing' : a.playable === false ? 'auto' : 'play';
  const sw = <Switch label={a.label} checked={checked} disabled={lockReason != null} disabledReason={lockReason ?? undefined} onChange={(on) => onToggle(a, on)} />;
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
      title={dev && mark === 'auto' ? NO_PLAY : undefined}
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
                <span className={styles.nm}>
                  <span className={styles.lb} title={a.label}>
                    {a.label}
                  </span>
                  {a.isNew && <span className={styles.new}>新</span>}
                  {format != null && <span className={styles.fmt}>{format}</span>}
                  {a.media?.bgm && <span className={styles.media}>BGM</span>}
                  {a.media?.face && <span className={styles.media}>表情</span>}
                  {a.media?.camera && <span className={styles.media}>相机</span>}
                  {changed && (
                    <span className={styles.chg} role="img" title="未保存" aria-label="未保存">
                      <Diamond tone="yellow" size={8} />
                    </span>
                  )}
                </span>
                <span className={styles.tr} title={a.missing ? (a.missingReason ?? '缺少资源') : (a.trigger ?? undefined)}>
                  {a.missing ? `⊘ ${(a.missingReason ?? '缺少资源').replace(/^缺少\s*/, '缺少 ')}` : (a.trigger ?? '')}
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
                {count != null && (
                  <span className={styles.ct} title="今日播放次数" data-zero={count === 0 || undefined}>
                    {a.missing ? '' : count}
                  </span>
                )}
              </span>
            ) : (
              <span className={styles.lb} title={a.label}>
                {a.label}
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
                      <span className={styles.tagT}>必需</span>
                    </span>
                  )}
                </span>
                {sw}
              </span>
            ) : (
              sw
            )
          }
        />
      </div>
    </div>
  );
});

/** 动作表：搜索和两个筛选、分区跳转条、列头，然后按分区的深色行（吸顶组头带已开 / 总数和分区说明）；点行在舞台上预览，开关整组提交。不在开发者模式时只有分区组头和各行的名字、▶、开关（缺资源的行不列）。 */
export function MotionTable(p: MotionTableProps) {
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
        lockReason={(p.offline ? '角色进程未运行' : p.lock ? '切换中 │ 输入暂停' : a.missing ? '缺少资源' : a.requiredReason) ?? null}
        compact={compact}
        onPick={pick}
        onToggle={toggle}
      />
    );
  };

  const importKey = p.onImport && (
    <span className={styles.imp}>
      <Btn variant="primary" icon="upload" onClick={p.onImport}>
        导入动作…
      </Btn>
    </span>
  );

  if (!p.dev)
    return (
      <div className={styles.mt} data-motions="">
        {importKey && <div className={styles.bar}>{importKey}</div>}
        <div className={styles.list} ref={listRef} role="grid" aria-label="全部动作">
          {p.groups.map((g) => {
            const present = g.rows.filter((x) => !x.a.missing);
            return (
              present.length > 0 && (
                <div key={g.key} className={styles.grp} data-group={g.key} role="rowgroup">
                  <div className={styles.gh}>
                    <TitleBar title={g.name} micro={`Sec / ${(g.key || 'etc').toUpperCase()}`} count={present.filter((x) => p.value(x.a)).length} total={present.length} />
                  </div>
                  {present.map(row)}
                </div>
              )
            );
          })}
        </div>
      </div>
    );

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
            placeholder="搜索动作"
            aria-label="搜索动作"
            onChange={(e) => setQ(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q) setQ('');
            }}
          />
          {q ? (
            <span className={styles.qx}>
              <IconBtn icon="close" label="清除搜索" size="sm" onClick={() => setQ('')} />
            </span>
          ) : (
            <span className={styles.qm}>
              <MicroLabel>Search</MicroLabel>
            </span>
          )}
        </span>
        <FilterChips
          label="筛选动作"
          multiple
          options={[{ value: 'miss', label: '仅显示缺少资源', count: missN }, ...(impN > 0 ? [{ value: 'imp', label: '仅显示导入动作', count: impN }] : [])]}
          value={[...(onlyMiss ? ['miss'] : []), ...(onlyImp ? ['imp'] : [])]}
          onChange={(v) => {
            setOnlyMiss(v.includes('miss'));
            setOnlyImp(v.includes('imp'));
          }}
        />
        {importKey}
      </div>
      <span className={styles.jump} role="group" aria-label="跳转到分区" data-hscroll="">
        {p.groups.map((g) => (
          <button key={g.key} type="button" aria-label={`跳转到 ${g.name}`} aria-current={g.key === here || undefined} onClick={() => jump(g.key)}>
            {g.name}
          </button>
        ))}
      </span>
      <div className={styles.cols} aria-hidden="true">
        <span className={styles.cells}>
          <span>
            名称 <MicroLabel>Name</MicroLabel>
          </span>
          <span className={styles.trH}>
            触发 <MicroLabel>Trigger</MicroLabel>
          </span>
          <span className={styles.duH}>时长</span>
          {p.hours && <span className={styles.ctH}>今日</span>}
        </span>
        <span className={styles.colsEnd}>
          开关 <MicroLabel>On/Off</MicroLabel>
        </span>
      </div>
      <div className={styles.list} ref={listRef} role="grid" aria-label="全部动作">
        {p.groups.map((g) => {
          const shown = g.rows.filter((x) => (!onlyMiss || x.a.missing) && (!onlyImp || x.a.id in imported) && (!qq || `${x.a.label}${x.a.trigger ?? ''}`.includes(qq)));
          return (
            <div key={g.key} className={styles.grp} data-group={g.key} role="rowgroup">
              <div className={styles.gh}>
                <TitleBar
                  title={g.name}
                  micro={`Sec / ${(g.key || 'etc').toUpperCase()}`}
                  count={g.rows.filter((x) => p.value(x.a)).length}
                  total={g.rows.length}
                  {...(SECTIONS[g.key] && !compact ? { note: SECTIONS[g.key]?.note } : {})}
                />
              </div>
              {shown.map(row)}
              {shown.length === 0 && <div className={styles.none}>{onlyMiss ? '本组无缺少资源的动作' : onlyImp ? '本组无导入动作' : '无匹配动作'}</div>}
            </div>
          );
        })}
      </div>
      {!p.externalCommit && (
        <div className={styles.save}>
          <SaveNote offline={p.offline} n={n} sparse={p.sparse} />
          {!p.offline && n > 0 && (
            <>
              <span className={styles.sp} />
              <Btn variant="text" onClick={p.onUndo}>
                撤销
              </Btn>
              <Btn variant="primary" loading={p.saving} onClick={p.onSave}>
                保存
              </Btn>
            </>
          )}
        </div>
      )}
    </div>
  );
}
