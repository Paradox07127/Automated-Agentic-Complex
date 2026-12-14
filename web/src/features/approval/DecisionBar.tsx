import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { VisualStateKey } from '../../domain';
import { Btn, Menu, StatusTag, type MenuItem } from '../../ui';
import styles from './DecisionBar.module.css';

/** 「等你决定」条里的一个操作。 */
interface DecisionAction {
  /** 按钮文字 */
  label: string;
  /** 文字后、不进读屏名称的部分（确认批准的剩余秒数） */
  tail?: ReactNode;
  /** 键帽，例如 esc、⏎ */
  kbd?: string;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因 */
  disabledReason?: string;
  /** 正在提交 */
  loading?: boolean;
  /** 点击 */
  onClick?: () => void;
  /** 开合键（详情）：当前是否展开，和它开合的区域 id */
  expanded?: boolean;
  controls?: string;
}

/** 「等你决定」条：一个对象一条，审批、复核共用；主按钮在最右；危险审批的批准只能用鼠标点。审批的顺序是「详情 │ 拒绝 │ 批准」。 */
export interface DecisionBarProps {
  /** 等什么：决定状态标记的颜色、形状和文字 */
  kind: 'approval' | 'review';
  /** 要决定的对象，一行 */
  title?: string;
  /** 一行元信息：剩余时间、未验证、产物 0/2 已看 */
  meta?: ReactNode;
  /** 危险审批：主按钮用危险样式，不响应回车和空格 */
  dangerous?: boolean;
  /** 主操作：批准、提交、接受 */
  primary: DecisionAction;
  /** 二级操作，最多 2 个，排在主按钮左边 */
  secondary?: DecisionAction[];
  /** 其余操作，收进 ⋯ */
  more?: MenuItem[];
  /** Esc：拒绝或关闭 */
  onEscape?: () => void;
  /** 外层（例如获得焦点的卡片）收到回车时要求显示「只能用鼠标点」 */
  hint?: boolean;
  /** 放在卡片底行：不画自己的边框，只留上分隔线 */
  inset?: boolean;
  /** 同屏已有别的主操作：主按钮降为 secondary */
  secondaryEmphasis?: boolean;
  /** 放在白纸卡上：按钮用 sm 胶囊 */
  size?: 'sm';
}

const STATE: Record<DecisionBarProps['kind'], VisualStateKey> = { approval: 'awaiting_approval', review: 'needs_review' };

const isActivation = (e: KeyboardEvent<HTMLElement>) => e.key === 'Enter' || e.key === ' ';
const onApprove = (e: KeyboardEvent<HTMLElement>) => !!(e.target as HTMLElement).closest('[data-approve]');

export function DecisionBar({ kind, title, meta, dangerous, primary, secondary = [], more, onEscape, hint, inset, secondaryEmphasis, size }: DecisionBarProps) {
  const { t } = useTranslation('features');
  const [blocked, setBlocked] = useState(false);

  // Esc decides from anywhere in the bar; a dangerous approve swallows Enter/Space so only a click approves.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && onEscape) {
      e.preventDefault();
      e.stopPropagation();
      onEscape();
    } else if (dangerous && isActivation(e) && onApprove(e)) {
      e.preventDefault();
      e.stopPropagation();
      setBlocked(true);
    }
  };
  const onKeyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (dangerous && isActivation(e) && onApprove(e)) e.preventDefault();
  };

  return (
    <div data-stub="DecisionBar" className={styles.bar} data-kind={kind} data-dangerous={dangerous || undefined} data-inset={inset || undefined} onKeyDown={onKeyDown} onKeyUp={onKeyUp}>
      <div className={styles.what}>
        <StatusTag state={STATE[kind]} />
        {title && (
          <span className={styles.title} title={title}>
            {title}
          </span>
        )}
        {meta != null && <span className={styles.meta}>{meta}</span>}
      </div>
      <div className={styles.acts}>
        {more && more.length > 0 && <Menu label={t('shared.moreActions')} icon="more" items={more} align="right" />}
        {secondary.slice(0, 2).map((a, i) => (
          // Index key: a toggling label must not remount the button and drop focus.
          <Btn key={i} variant="secondary" size={size} kbd={a.kbd} disabled={a.disabled} disabledReason={a.disabledReason} loading={a.loading} aria-expanded={a.expanded} aria-controls={a.expanded ? a.controls : undefined} onClick={a.onClick}>
            {a.label}
          </Btn>
        ))}
        <span data-approve="" className={styles.approve}>
          <Btn
            variant={dangerous ? 'danger' : secondaryEmphasis ? 'secondary' : 'primary'}
            size={size}
            kbd={dangerous ? undefined : primary.kbd}
            mouseOnly={dangerous}
            disabled={primary.disabled}
            disabledReason={primary.disabledReason}
            loading={primary.loading}
            onClick={primary.onClick}
          >
            {primary.label}
            {primary.tail}
          </Btn>
        </span>
      </div>
      {dangerous && (hint || blocked) && (
        <p className={styles.hint} role="alert">
          {t('approval.mouseOnly', { action: primary.label })}
        </p>
      )}
    </div>
  );
}
