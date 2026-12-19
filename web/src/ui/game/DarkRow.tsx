import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { gameClips } from '../../design/gameClips.generated';
import { useGameClip } from '../fx/useGameClip';
import { Diamond, MicroLabel } from './Marks';
import styles from './DarkRow.module.css';

/** 左格状态：可播 ▶、缺资源 ⊘、由行为自动触发、已改（可恢复默认）↺、空心菱形（未选的选项）、出错 ⚠（橙色左边，状态行和失败行）、完成 ✓（黄）、新的待处理（红点橙菱形，橙色左边）。 */
export type DarkRowMark = 'play' | 'missing' | 'auto' | 'changed' | 'hollow' | 'warn' | 'ok' | 'new';

/** ▶ 深色行（游戏档案页语音行）：左格放状态，主体是名字和副行，右侧槽放控件；悬停变亮，选中左缘 4 px 黄、左格变黄带呼吸框。紧凑款左格 34（925）。 */
export interface DarkRowProps {
  /** 名字 */
  title: ReactNode;
  /** 名字下的一行 */
  sub?: ReactNode;
  /** 副行里跟在 sub 后面的标签（Pill 等），不随 sub 省略 */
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
  /** 紧凑款：左格 34、矮一号 */
  compact?: boolean;
  /** 副行（种类，如「批准」）放在名字上面，读屏也先读它 */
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
  if (mark === 'auto')
    return (
      <span className={styles.auto}>
        <svg viewBox="0 0 24 24" width="16" height="16" focusable="false">
          <path d="M5 12a7 7 0 0 1 12-4.9M19 12a7 7 0 0 1-12 4.9" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M17.5 3v4.5H13M6.5 21v-4.5H11" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
        <MicroLabel>AUTO</MicroLabel>
      </span>
    );
  const path = {
    play: <path d="M7 4.5v15l12-7.5z" fill="currentColor" />,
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
    <svg className={styles.glyph} viewBox="0 0 24 24" width="18" height="18" focusable="false">
      {path}
    </svg>
  );
}

/** The selected lead's inner frame, breathing with charMarkLoop. */
function Breath() {
  const ref = useRef<HTMLElement>(null);
  useGameClip(gameClips.charMarkLoop, ref, { autoplay: true });
  return <i ref={ref} className={styles.frame} data-g="root" />;
}

export function DarkRow({ title, sub, tags, mark = 'play', lead, noLead, badge, state, compact, subFirst, selected = false, end, onPress }: DarkRowProps) {
  const { t } = useTranslation(['game', 'common']);
  const say = !noLead && mark in SAY ? t(SAY[mark as keyof typeof SAY]) : '';
  const subLine =
    tags != null ? (
      <span className={styles.subLine} data-sub="">
        {sub != null && <span className={styles.sub}>{sub}</span>}
        <span className={styles.tags}>{tags}</span>
      </span>
    ) : (
      sub != null && (
        <span className={styles.sub} data-sub="">
          {sub}
        </span>
      )
    );
  const inner = (
    <>
      {!noLead && (
        <span className={styles.lead} aria-hidden="true" data-lead="">
          {selected && <Breath />}
          {lead ?? <Glyph mark={mark} />}
        </span>
      )}
      <span className={styles.body}>
        {subFirst && subLine}
        <span className={styles.title}>{title}</span>
        {!subFirst && subLine}
        {say && <span className={styles.vh}>{t('darkRow.markSuffix', { word: say })}</span>}
      </span>
    </>
  );
  return (
    <div
      className={styles.row}
      data-stub="DarkRow"
      data-mark={mark}
      data-selected={selected || undefined}
      data-state={state}
      data-compact={compact || undefined}
      data-no-lead={noLead || undefined}
      data-depth=""
    >
      {onPress ? (
        <button type="button" className={styles.hit} aria-pressed={selected} onClick={onPress}>
          {inner}
        </button>
      ) : (
        <div className={styles.hit}>{inner}</div>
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
