import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { CompactCtx, useCompact } from './compact';
import { EffectTag } from './EffectTag';
import { InfoTip } from './InfoTip';
import styles from './SRow.module.css';

export { useCompact } from './compact';

/** 设置行（设置页、首次设置、角色 › 设定共用）：底板随主题；标题、ⓘ、标记，一行说明，右列控件；能被设置搜索按 id 定位。其余 `data-*` 原样放到行上。
 *  在 SRowFootScope 里时说明不占行，指向、聚焦或选中这一行时由同一范围里的 SRowFoot 显示。 */
export interface SRowProps {
  /** 设置 id，作为锚点和搜索目标 */
  id: string;
  /** 标题 */
  title: string;
  /** 常显的一行副标题，在 SRowFootScope 里也留在行里 */
  subtitle?: ReactNode;
  /** 副标题的语义色（只换字色，行高不变） */
  subtitleTone?: 'warn' | 'danger' | undefined;
  /** 说明，只显示 1 行，超出省略 */
  desc?: ReactNode;
  /** 说明的语义色 */
  descTone?: 'attention' | 'bad' | 'ok' | undefined;
  /** 说明收进标题旁的 ⓘ，不占一行 */
  tip?: string | undefined;
  /** 标题后的标记（删数据、待重启、DEV） */
  marks?: ReactNode;
  /** 右列控件 */
  control: ReactNode;
  /** 生效方式，非 now 时显示生效标签 */
  effect?: 'now' | 'backend' | 'character';
  /** 已保存、未生效（⟳ 待应用） */
  pending?: boolean;
  /** 上一行的子行，缩进 */
  indent?: boolean | undefined;
  /** 标题和控件顶端对齐，给说明里放列表的行 */
  tall?: boolean | undefined;
  /** 控件可折成第二行 */
  wrap?: boolean | undefined;
  /** dark：角色面板里的行（任一主题都是深色平底板、14.5 字） */
  tone?: 'dark' | undefined;
  /** 选中（键盘或页面当前指着的行）：黄框；在 SRowFootScope 里指向的行也画黄框 */
  selected?: boolean | undefined;
  /** 禁用 */
  disabled?: boolean | undefined;
  /** 禁用原因，悬停整行时显示 */
  disabledReason?: string | undefined;
  className?: string | undefined;
  /** 行下方的附加内容（依赖链、列表） */
  children?: ReactNode;
  [data: `data-${string}`]: string | boolean | undefined;
}

/** What a row hands to the foot line. */
interface FootNote {
  id: string;
  title: string;
  desc: ReactNode;
  tone: SRowProps['descTone'];
}

type From = 'point' | 'select';
type Report = (from: From, id: string, note: FootNote | null) => void;

const ReportCtx = createContext<Report | null>(null);
const NoteCtx = createContext<FootNote | null>(null);

/** 设置行说明的范围：里面的 SRow 不在行里画说明，指向、聚焦或选中时交给同一范围里的 SRowFoot。 */
export interface SRowFootScopeProps {
  /** 设置行和放 SRowFoot 的底部条 */
  children: ReactNode;
}

export function SRowFootScope({ children }: SRowFootScopeProps) {
  const [notes, setNotes] = useState<Record<From, FootNote | null>>({ point: null, select: null });
  const report = useCallback<Report>(
    (from, id, note) =>
      setNotes((was) => {
        if (note == null && was[from]?.id !== id) return was;
        return { ...was, [from]: note };
      }),
    [],
  );
  return (
    <ReportCtx.Provider value={report}>
      <NoteCtx.Provider value={notes.point ?? notes.select}>
        <div className={styles.scope} data-stub="SRowFootScope">
          {children}
        </div>
      </NoteCtx.Provider>
    </ReportCtx.Provider>
  );
}

/** 窄栏里的设置行（功能详情栏 .fc-row）：29 高、白 7% 平底板、12.5 字、左 10 右 8 内边距、行距 3；没指定尺寸的控件取最小档。 */
export interface SRowCompactScopeProps {
  /** 设置行 */
  children: ReactNode;
}

export function SRowCompactScope({ children }: SRowCompactScopeProps) {
  return <CompactCtx.Provider value>{children}</CompactCtx.Provider>;
}

/** 页面底部的说明行：显示正被指向、聚焦或选中的设置行的标题和说明；没有时留空。读屏从行本身读说明，这里跳过。 */
export function SRowFoot() {
  const note = useContext(NoteCtx);
  return (
    <p className={styles.foot} data-stub="SRowFoot" data-tone={note?.tone} aria-hidden="true" title={note && typeof note.desc === 'string' ? note.desc : undefined}>
      {note && (
        <>
          <b>{note.title}</b>
          <span>{note.desc}</span>
        </>
      )}
    </p>
  );
}

export function SRow({ id, title, subtitle, subtitleTone, desc, descTone, tip, marks, control, effect = 'now', pending, indent, tall, wrap, tone, selected, disabled, disabledReason, className, children, ...data }: SRowProps) {
  const scope = useContext(ReportCtx);
  const compact = useCompact();
  // A row marked data-keep-description keeps it in the row rather than in the foot line; a tone can come with a switch flip, so it does not.
  const report = data['data-keep-description'] ? null : scope;
  const descId = `set-${id}-desc`;
  const note = useMemo(() => (desc != null ? { id, title, desc, tone: descTone } : null), [id, title, desc, descTone]);

  useEffect(() => {
    if (!report || !selected || !note) return;
    report('select', note.id, note);
    return () => report('select', note.id, null);
  }, [report, selected, note]);
  useEffect(() => () => report?.('point', id, null), [report, id]);
  // The row is pointed at while it is hovered or holds focus; either one alone keeps it in the foot line.
  const at = useRef({ hover: false, focus: false });
  useEffect(() => {
    if (report && (at.current.hover || at.current.focus)) report('point', id, note);
  }, [report, id, note]);

  const start = (how: 'hover' | 'focus') => {
    at.current[how] = true;
    if (note) report?.('point', id, note);
  };
  const end = (how: 'hover' | 'focus') => {
    at.current[how] = false;
    if (!at.current.hover && !at.current.focus) report?.('point', id, null);
  };
  const enter = report ? () => start('hover') : undefined;
  const leave = report ? () => end('hover') : undefined;
  const focus = report ? () => start('focus') : undefined;
  const blur = report ? (e: FocusEvent<HTMLDivElement>) => !e.currentTarget.contains(e.relatedTarget) && end('focus') : undefined;

  return (
    <div
      id={`set-${id}`}
      role="group"
      aria-labelledby={`set-${id}-title`}
      aria-describedby={desc != null ? descId : undefined}
      aria-disabled={disabled || undefined}
      title={disabled ? disabledReason : undefined}
      className={className ? `${styles.row} ${className}` : styles.row}
      data-stub="SRow"
      data-effect={effect === 'now' ? undefined : effect}
      data-pending={pending || undefined}
      {...data}
      data-sub={indent || undefined}
      data-tall={tall || undefined}
      data-sel={selected || undefined}
      data-foot={scope ? '' : undefined}
      data-compact={compact || undefined}
      data-theme={tone}
      onMouseEnter={enter}
      onMouseLeave={leave}
      onFocus={focus}
      onBlur={blur}
    >
      <div className={styles.lab}>
        <div className={styles.tt}>
          <span id={`set-${id}-title`} title={disabled && disabledReason ? undefined : title}>
            {title}
          </span>
          {tip && <InfoTip>{tip}</InfoTip>}
          {effect !== 'now' && <EffectTag target={effect} pending={pending} />}
          {marks}
        </div>
        {subtitle != null && (
          <div className={styles.st} data-tone={subtitleTone} title={typeof subtitle === 'string' ? subtitle : undefined}>
            {subtitle}
          </div>
        )}
        {desc != null && (
          <div id={descId} className={report ? styles.vh : styles.d} data-tone={descTone} title={!report && typeof desc === 'string' ? desc : undefined}>
            {desc}
          </div>
        )}
      </div>
      <div className={styles.ctl} data-wrap={wrap || undefined} inert={disabled || undefined}>
        {control}
      </div>
      {children != null && <div className={styles.extra}>{children}</div>}
    </div>
  );
}
