import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { Diamond, MicroLabel } from './Marks';
import styles from './DarkRow.module.css';

/** 左格状态：可播 ▶、缺资源 ⊘、由行为自动触发、已改（可恢复默认）↺、空心菱形（未选的选项）、出错 ⚠（橙色左边，状态行和失败行）、完成 ✓（黄）、新的待处理（红点橙菱形，橙色左边）。 */
export type DarkRowMark = 'play' | 'missing' | 'auto' | 'changed' | 'hollow' | 'warn' | 'ok' | 'new';

/** 行内的小标签（动作的「表情」「相机」、舞蹈的「镜头」「音乐」）；off 是缺的那一项，只画描边。 */
export interface DarkRowChip {
  label: string;
  off?: boolean;
}

/** ▶ 深色行（.g-lrow）：34 高，左格放状态，名字和一句小字同一行，右端条码纹；选中是黄框加黄左格。
 *  kind 给角色面板的列表行（36 高、按样机分列）：voice 语音（名字 72 · 台词 · 「已缓存」）、motion 动作库（名字 160 · 来源标签 70 · 分区 72 · 小标签 · 时长 46）、
 *  dance 舞蹈库（名字 · 小标签 · 时长 34 · 行尾，不画条码纹）。 */
export interface DarkRowProps {
  /** 名字 */
  title: ReactNode;
  /** 名字后的一句小字（语音的台词） */
  sub?: ReactNode;
  /** 小字后面的标签（Pill 等），不随小字省略 */
  tags?: ReactNode;
  /** 左格，默认 play */
  mark?: DarkRowMark;
  /** 左格里放这个代替 mark 的图形（序号、CHG 菱形）；mark 仍定左格的底色 */
  lead?: ReactNode;
  /** 不画左格（表情格） */
  noLead?: boolean;
  /** 右上角的 NEW 标 */
  badge?: 'new';
  /** busy：应用中，一道黄光扫过、左格下一小段进度；fail：没改成，左缘红 */
  state?: 'busy' | 'fail';
  /** 紧凑款（舞蹈曲目行 .cr-trk）：30 高、左格 30、13.5 字 */
  compact?: boolean;
  /** 角色面板的列表行 */
  kind?: 'voice' | 'motion' | 'dance';
  /** 来源标签列（动作库的「自带」「导入」） */
  tag?: ReactNode;
  /** 分区列（动作库的「待机」） */
  meta?: ReactNode;
  /** 小标签（动作的「表情」，舞蹈的「镜头」） */
  chips?: DarkRowChip[];
  /** 时长列 */
  len?: ReactNode;
  /** 行尾的淡字标（语音的「已缓存」） */
  label?: ReactNode;
  /** 在演出列表里的序号：行尾黄方块（舞蹈库 .in） */
  queue?: number;
  /** 行尾白圆「+」：加进演出列表（舞蹈库 .add）；addLabel 是它的读屏名 */
  onAdd?: () => void;
  addLabel?: string;
  /** 「+」现在不能用：灰掉，不响应点击 */
  addDisabled?: boolean;
  /** 「+」不能用的原因，悬停时显示（addDisabled 时必给） */
  addDisabledReason?: string;
  /** 副行（种类，如「批准」）放在名字上面，两行排，读屏也先读它 */
  subFirst?: boolean;
  /** 选中（正在预览、正在穿） */
  selected?: boolean;
  /** 右侧槽：开关、步进器等控件，不在按下区域里 */
  end?: ReactNode;
  /** 给了就是按钮（左格加主体），选中写 aria-pressed；不给是静态行 */
  onPress?: () => void;
}

/** What a screen reader hears after the name for each mark. */
const SAY = { missing: 'game:darkRow.missing', auto: 'game:darkRow.auto', changed: 'game:changed', warn: 'common:status.error', new: 'common:status.pending' } as const satisfies Partial<Record<DarkRowMark, string>>;

function Glyph({ mark }: { mark: DarkRowMark }) {
  if (mark === 'hollow') return <Diamond tone="hollow" size={10} />;
  if (mark === 'new') return <Diamond size={8} />;
  // ▶ (.pl::before): an 8×10 triangle.
  if (mark === 'play') return <i className={styles.tri} />;
  if (mark === 'auto')
    return (
      <span className={styles.auto}>
        <svg viewBox="0 0 24 24" width="14" height="14" focusable="false">
          <path d="M5 12a7 7 0 0 1 12-4.9M19 12a7 7 0 0 1-12 4.9" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M17.5 3v4.5H13M6.5 21v-4.5H11" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
        <MicroLabel>AUTO</MicroLabel>
      </span>
    );
  const path = {
    missing: (
      <g fill="none" stroke="currentColor" strokeWidth="2.2">
        <circle cx="12" cy="12" r="7.5" />
        <path d="M6.8 17.2 17.2 6.8" />
      </g>
    ),
    changed: (
      <g fill="none" stroke="currentColor" strokeWidth="2.2">
        <path d="M7.5 8.5A7 7 0 1 1 5 13.5" />
        <path d="M4 4.5v5h5" />
      </g>
    ),
    warn: <path d="M12 3.5 21.5 20h-19zM12 10v4.5M12 16.5v2" fill="none" stroke="currentColor" strokeWidth="2.2" />,
    ok: <path d="M4.5 12.5 10 18 19.5 6.5" fill="none" stroke="currentColor" strokeWidth="2.6" />,
  }[mark];
  return (
    <svg className={styles.glyph} viewBox="0 0 24 24" width="16" height="16" focusable="false">
      {path}
    </svg>
  );
}

export function DarkRow({ title, sub, tags, mark = 'play', lead, noLead, badge, state, compact, kind, tag, meta, chips, len, label, queue, onAdd, addLabel, addDisabled, addDisabledReason, subFirst, selected = false, end, onPress }: DarkRowProps) {
  const { t } = useTranslation(['game', 'common']);
  const say = !noLead && mark in SAY ? t(SAY[mark as keyof typeof SAY]) : '';
  const subLine = sub != null && (
    <span className={styles.sub} data-sub="">
      {sub}
    </span>
  );
  const inner = (
    <>
      {!noLead && (
        <span className={styles.lead} aria-hidden="true" data-lead="">
          {lead ?? <Glyph mark={mark} />}
        </span>
      )}
      {subFirst ? (
        <span className={styles.stack}>
          {subLine}
          <span className={styles.title}>{title}</span>
        </span>
      ) : (
        <>
          <span className={styles.title}>{title}</span>
          {tag != null && <span className={styles.tag}>{tag}</span>}
          {meta != null && <span className={styles.meta}>{meta}</span>}
          {subLine}
        </>
      )}
      {tags != null && <span className={styles.tags}>{tags}</span>}
      {chips != null && (
        <span className={styles.chips}>
          {chips.map((c) => (
            <i key={c.label} data-off={c.off || undefined}>
              {c.label}
            </i>
          ))}
        </span>
      )}
      {label != null && <span className={styles.label}>{label}</span>}
      {len != null && <span className={`${styles.len} num`}>{len}</span>}
      {say && <span className={styles.vh}>{t('darkRow.markSuffix', { word: say })}</span>}
    </>
  );
  return (
    <div
      className={styles.row}
      data-stub="DarkRow"
      data-mark={mark}
      data-kind={kind}
      data-compact={compact || undefined}
      data-selected={selected || undefined}
      data-state={state}
      data-no-lead={noLead || undefined}
      data-end={end != null || queue != null || onAdd != null || undefined}
      data-depth=""
    >
      {onPress ? (
        <button type="button" className={styles.hit} aria-pressed={selected} onClick={onPress}>
          {inner}
        </button>
      ) : (
        <div className={styles.hit}>{inner}</div>
      )}
      {queue != null && (
        <span className={`${styles.queue} num`} aria-hidden="true">
          {queue}
        </span>
      )}
      {onAdd && (
        <span className={styles.add}>
          <button
            type="button"
            aria-label={addLabel}
            aria-disabled={addDisabled || undefined}
            title={addDisabled ? addDisabledReason : undefined}
            onClick={() => {
              if (!addDisabled) onAdd();
            }}
          >
            +
          </button>
        </span>
      )}
      {end != null && <div className={styles.end}>{end}</div>}
      {badge === 'new' && (
        <span className={styles.badge} data-badge="new" aria-hidden="true">
          NEW
        </span>
      )}
    </div>
  );
}
