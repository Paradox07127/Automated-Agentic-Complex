import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AGENT_NAME, formatRemaining, isUrgent, type Approval, type ApprovalOutcome } from '../../domain';
import i18next from '../../i18n';
import type { CardAction } from '../../surfaces/stack/actions';
import { Btn, Fraction, Menu, type MenuItem } from '../../ui';
import { Fold } from '../../ui/Fold';
import { labelTable } from '../labelTable';
import { approvalOrigin, cwdFrom, fieldsOf, scopeLine, type ApprovalView, type Fields } from './approvalView';
import { CmdBlock } from './CmdBlock';
import { dangerRuleText } from './dangerRule';
import { DecisionBar } from './DecisionBar';
import { DecisionReceipt } from './DecisionReceipt';
import { DiffPreview } from './DiffPreview';
import { useCountdown } from './useCountdown';
import styles from './ApprovalCard.module.css';
import receiptStyles from './DecisionReceipt.module.css';

export type { ApprovalOutcome } from '../../domain';

/** 「命中危险规则：强制推送 Git 分支」; an unknown rule keeps only the head, its code in the tooltip. */
export function ruleLine(rule: string): string {
  const text = dangerRuleText(rule);
  return text === dangerRuleText('') ? text : i18next.t('features:approval.ruleLine', { rule: text });
}

/** 审批卡：主窗口和桌面共用；直角面板，按钮在卡内的 DecisionBar，依次「详情 │ 拒绝 │ 批准」；危险时批准只能鼠标点，且要点两次。 */
export interface ApprovalCardProps {
  /** 审批数据；没有时从 view 读（桌面栈的角色审批） */
  approval?: Approval;
  /** 桌面栈的审批视图：预览块、⋯ 菜单、超时后果；links 为假时不显示会话 / 时间线 / 去终端 */
  view?: ApprovalView;
  /** ⋯ 菜单里一项的动作 */
  onExtra?: (action: CardAction) => void;
  /** 主窗口填满容器 / 桌面宽 360，默认 main */
  surface?: 'main' | 'desk';
  /** 叠放计数「1/3」 */
  position?: { index: number; total: number };
  /** 差异预览默认展开 */
  previewOpen?: boolean;
  /** 已处理的回执；null 为待决定 */
  outcome?: ApprovalOutcome | null;
  /** 「时间线 ↗」不能跳时的原因；给了就禁用，没有 onOpenTimeline 时默认「这次审批没有记到对话轮次」 */
  timelineReason?: string;
  /** 「会话 ↗」不能跳时的原因；给了就禁用，没有 onOpenSession 时默认「没有会话关联」 */
  sessionReason?: string;
  /** 决定；派活卡附带选中的模式；主窗口的工具卡拒绝时可附一句理由 */
  onDecide?: (decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string) => void;
  /** 会话 ↗ */
  onOpenSession?: () => void;
  /** 时间线 ↗：在诊断的对话轮次里打开这张卡所在的那一轮 */
  onOpenTimeline?: () => void;
  /** 桌面浮窗栈的白纸卡：胶带、右上倒计时、目录和链接收进折叠段、卡内底行放拒绝 / 批准胶囊；top 为假时批准降为次要按钮 */
  paper?: { top: boolean };
  /** 白纸卡的紧凑版（浮窗栈收起时的顶卡）：只有倒计时、标题和拒绝 / 批准 */
  compact?: boolean;
  /** 决定已发出、还没回复：批准、拒绝和本对话都允许都不再响应 */
  busy?: boolean;
}

/** How long a dangerous 批准 stays 确认批准 waiting for the second click. */
export const CONFIRM_MS = 3500;

/** 「（n 秒）」 after 确认批准: whole seconds left of CONFIRM_MS since it mounted; hidden from the button's name. */
export function ConfirmLeft() {
  const { t } = useTranslation(['features', 'common']);
  const [end] = useState(() => Date.now() + CONFIRM_MS);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  return <span aria-hidden="true">{t('approval.confirmLeft', { seconds: Math.max(1, Math.ceil((end - now) / 1000)) })}</span>;
}

/** 批准 on every approval surface: a dangerous one first turns into 确认批准（n 秒）, and only a second press within CONFIRM_MS decides. */
export function useApprove(dangerous: boolean, decide: () => void) {
  const { t } = useTranslation(['features', 'common']);
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const press = () => {
    if (!dangerous) return decide();
    clearTimeout(timer.current);
    if (!confirming) {
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), CONFIRM_MS);
      return;
    }
    setConfirming(false);
    decide();
  };
  return { press, name: confirming ? t('approval.confirmApprove') : t('common:actions.approve'), tail: confirming ? <ConfirmLeft /> : null };
}

/** 「剩余 41 秒」 on every approval surface: text only, orange for its last 10 s. */
export function TimeLeft({ secondsLeft }: { secondsLeft: number | null }) {
  return (
    <span role="timer" className={styles.left} data-urgent={isUrgent(secondsLeft) || undefined}>
      {formatRemaining(secondsLeft)}
    </span>
  );
}

export function ApprovalCard({ approval: given, view, onExtra, surface = 'main', position, previewOpen, outcome = null, timelineReason, sessionReason, onDecide, onOpenSession, onOpenTimeline, paper, compact, busy = false }: ApprovalCardProps) {
  const { t } = useTranslation(['features', 'common']);
  const approval: Fields = given ?? fieldsOf(view!);
  const left = useCountdown(approval.seconds_left, outcome == null);
  const [scope, setScope] = useState(false);
  const [hint, setHint] = useState(false);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const detailsId = useId();
  const dispatch = approval.dispatch;
  const [mode, setMode] = useState(dispatch?.mode);
  const danger = approval.dangerous;
  // The command box shows the command the title repeats: the tool name takes the title's place and leaves the meta line.
  const boxed = !!approval.cmd && !(paper && compact);
  const expired = outcome == null && left != null && left <= 0;
  const shown: ApprovalOutcome | null = outcome ?? (expired ? { kind: 'expired', at: approval.since + (approval.window_s ?? 0) * 1000 } : null);
  const live = shown == null;
  const agent = AGENT_NAME[approval.agent] ?? (approval.agent || t('approval.session'));
  const sourceTip = [approval.source, approval.display_session].filter(Boolean).join(' │ ');
  const decide = (session: boolean) => {
    if (!busy) onDecide?.(!danger && approval.scope_ok && session ? 'allow_session' : 'allow', dispatch ? mode : undefined);
  };
  const approve = useApprove(danger, () => decide(scope));
  const allow = () => {
    if (!busy) approve.press();
  };
  const said = reason.trim();
  const deny = () => {
    if (busy) return;
    if (said) onDecide?.('deny', undefined, said);
    else onDecide?.('deny');
  };
  const grants = !danger && approval.scope_ok ? scopeLine(approval.session_scope) : null;
  const covers = live && grants && <p className={styles.meta}>{grants}</p>;
  const timelineOff = !onOpenTimeline || !!timelineReason;
  const sessionOff = !onOpenSession || !!sessionReason;

  // Esc denies from anywhere in the card; ⏎ approves only when the card itself has focus; DecisionBar guards its own buttons.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!live) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      deny();
    } else if (e.key === 'Enter' && e.target === e.currentTarget) {
      e.preventDefault();
      e.stopPropagation();
      if (danger) setHint(true);
      else allow();
    }
  };

  const links = (!view || view.links) && (
    <p className={styles.meta}>
      {approval.cwd && (
        <span>
          {t('approval.dir')} <code>{approval.cwd}</code>
        </span>
      )}
      <Btn variant="link" disabled={sessionOff} disabledReason={sessionReason ?? t('approval.noSession')} tip={t('approval.openSessionTip')} onClick={onOpenSession}>
        {t('approval.sessionLink')}
      </Btn>
      <Btn variant="link" disabled={timelineOff} disabledReason={timelineReason ?? t('approval.noTurn')} tip={t('approval.openTurnTip')} onClick={onOpenTimeline}>
        {t('approval.timelineLink')}
      </Btn>
    </p>
  );
  const scopeBox = live && !danger && approval.scope_ok && (
    <label className={styles.chk}>
      <input type="checkbox" checked={scope} onChange={(e) => setScope(e.target.checked)} />
      {t('approval.scopeCheck')}
    </label>
  );
  const from = dispatch && cwdFrom(dispatch);
  const dispatchMeta = (
    <>
      {dispatch && (
        <p className={styles.meta}>
          <span>{t('approval.dispatchTo')}</span>
          <code>{AGENT_NAME[dispatch.target] ?? dispatch.target}</code>
          <span>{dispatch.prompt}</span>
        </p>
      )}
      {dispatch && (
        <p className={styles.meta}>
          {t('approval.dir')} <code>{dispatch.cwd}</code>
          {from && <span>{from}</span>}
        </p>
      )}
      {dispatch?.source === 'voice' && dispatch.utterance && (
        <p className={styles.meta}>
          <span>{t('approval.utterance')}</span>
          <span>{dispatch.utterance}</span>
        </p>
      )}
      {live && dispatch && dispatch.modes.length > 1 && (
        <p className={styles.meta} role="radiogroup" aria-label={t('approval.runMode')}>
          {dispatch.modes.map((m) => (
            <label key={m} className={styles.chk}>
              <input type="radio" name={`mode-${approval.id}`} checked={mode === m} onChange={() => setMode(m)} />
              {MODE_LABEL[m] ?? m}
            </label>
          ))}
        </p>
      )}
    </>
  );
  const body = (
    <>
      {approval.cmd && <CmdBlock cmd={approval.cmd} truncated={approval.summary_truncated} origLen={approval.orig_len} paper={paper != null} />}
      {approval.content_preview && <DiffPreview preview={approval.content_preview} defaultOpen={previewOpen} />}
      {dispatchMeta}
    </>
  );
  const preview = view?.previewText && <pre className={styles.preview}>{view.previewText}</pre>;
  const more: MenuItem[] = (view?.extra ?? []).map((x) => ({ kind: 'item', label: x.label, onSelect: () => onExtra?.(x.action) }));
  // Without links the timeout says what happened to the call, with no 去终端.
  const receipt =
    shown &&
    (view && !view.links && shown.kind === 'expired' ? (
      <div data-stub="DecisionReceipt" className={receiptStyles.root} data-kind="expired" role="status">
        <div className={receiptStyles.line}>
          <span className={receiptStyles.mark} aria-hidden="true" />
          <span>{t('approval.receipt.expired')}</span>
        </div>
        <p className={receiptStyles.note}>{t('approval.receipt.consequence', { note: view.expiredNote })}</p>
      </div>
    ) : (
      <DecisionReceipt outcome={shown} agent={agent} origin={approvalOrigin(approval)} onGoTerminal={onOpenSession} />
    ));
  const title = (
    <>
      {danger && (
        <span className={styles.dsq} aria-hidden="true">
          ■{' '}
        </span>
      )}
      {boxed ? approval.tool || approval.title : approval.title}
      {danger && <span className={styles.vh}>{t('approval.dangerSuffix')}</span>}
    </>
  );
  const rule = danger && approval.danger_rule && (
    <p className={styles.rule} title={approval.danger_rule}>
      {ruleLine(approval.danger_rule)}
    </p>
  );

  // Only a broker tool card's deny carries a reason; a role approval's answer has no field for one.
  const onReasonKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Enter') deny();
    else setOpen(false);
  };
  const reasonField = live && given && !dispatch && (
    <input
      className={styles.reason}
      type="text"
      aria-label={t('approval.bar.reasonLabel', { action: t('common:actions.deny') })}
      placeholder={t('approval.bar.reasonPlaceholder')}
      maxLength={500}
      value={reason}
      onChange={(e) => setReason(e.target.value)}
      onKeyDown={onReasonKey}
    />
  );
  // 详情 opens what the card does not show at once: the directory and links, and the reason a deny may carry.
  const details = (links || reasonField) && (
    <div id={detailsId} className={styles.details}>
      {links}
      {reasonField}
    </div>
  );

  // Enter or Space on a dangerous 批准 shows the same hint as Enter on the card.
  const onPaperKey = (e: KeyboardEvent<HTMLElement>) => {
    onKeyDown(e);
    if (live && danger && (e.key === 'Enter' || e.key === ' ') && (e.target as HTMLElement).closest('[data-approve]')) setHint(true);
  };

  if (paper) {
    return (
      <div className={styles.wrap} data-surface={surface}>
        <article
          data-stub="ApprovalCard"
          data-theme="light"
          className={styles.paper}
          data-surface={surface}
          data-dangerous={danger || undefined}
          data-outcome={shown?.kind}
          data-compact={compact || undefined}
          tabIndex={0}
          aria-label={t('approval.cardLabel', { title: approval.title })}
          onKeyDown={onPaperKey}
        >
          <header className={styles.pHead}>
            <span className={styles.pLeft} aria-hidden="true">
              <span className={styles.pArt} data-art-slot="paper-tape" aria-hidden="true" />
            </span>
            {live && <TimeLeft secondsLeft={left} />}
            {position && (
              <span className={`${styles.pCount} num`}>
                {position.index}/{position.total}
              </span>
            )}
          </header>
          {!compact && (
            <p className={styles.pSrc}>
              {approval.tool && !boxed && (
                <span className={styles.kv}>
                  <b aria-hidden="true">Tool</b>
                  <code>{approval.tool}</code>
                </span>
              )}
              <span className={styles.source} title={sourceTip}>{approval.source}</span>
            </p>
          )}
          <h3 className={styles.pTitle}>{title}</h3>
          {!compact && (
            <>
              {rule}
              {body}
              {preview}
              <Fold id={`approval-${approval.id}`} label={t('common:actions.details')} summary={approval.cwd ?? undefined}>
                {links}
                {live && <p className={styles.meta}>{t('approval.hoverNoPause')}</p>}
                {scopeBox}
              </Fold>
            </>
          )}
          {receipt}
          {live && danger && hint && (
            <p className={styles.pHint} role="alert">
              {t('approval.mouseOnly', { action: t('common:actions.approve') })}
            </p>
          )}
          {!compact && covers}
          {live && (
            <div className={styles.pFoot}>
              {more.length > 0 && <Menu label={t('shared.moreActions')} icon="more" items={more} align="right" />}
              <Btn variant="secondary" size="lg" tail="close" loading={busy} onClick={deny}>
                {t('common:actions.deny')}
              </Btn>
              {!danger && approval.scope_ok && (
                <Btn variant="secondary" size="lg" loading={busy} onClick={() => decide(true)}>
                  {t('common:actions.allowForThisChat')}
                </Btn>
              )}
              <span data-approve="" className={styles.approve}>
                <Btn variant={danger ? 'danger' : paper.top ? 'primary' : 'secondary'} size="lg" tail="check" mouseOnly={danger} loading={busy} onClick={allow}>
                  {approve.name}
                  {approve.tail}
                </Btn>
              </span>
            </div>
          )}
        </article>
      </div>
    );
  }

  return (
    <div className={styles.wrap} data-surface={surface}>
      <article
        data-stub="ApprovalCard"
        className={styles.card}
        data-surface={surface}
        data-dangerous={danger || undefined}
        data-outcome={shown?.kind}
        tabIndex={0}
        aria-label={t('approval.cardLabel', { title: approval.title })}
        onKeyDown={onKeyDown}
      >
        <header className={styles.head}>
          <h3 className={styles.title}>{title}</h3>
          {position && <Fraction value={position.index} total={position.total} />}
        </header>
        <p className={styles.src}>
          {!boxed && <code>{approval.tool}</code>}
          <span className={styles.source} title={sourceTip}>{approval.source}</span>
        </p>
        {rule}
        {body}
        {preview}
        {open && details}
        {scopeBox}
        {covers}
        {receipt}
        {live && (
          <DecisionBar
            inset
            kind="approval"
            dangerous={danger}
            meta={<TimeLeft secondsLeft={left} />}
            primary={{ label: approve.name, tail: approve.tail, kbd: '⏎', loading: busy, onClick: allow }}
            // 本对话都允许 is the scope box above, ticked before 批准.
            secondary={[...(details ? [{ label: t('common:actions.details'), expanded: open, controls: detailsId, onClick: () => setOpen(!open) }] : []), { label: t('common:actions.deny'), kbd: 'esc', disabled: busy, onClick: deny }]}
            more={more}
            onEscape={deny}
            hint={hint}
          />
        )}
      </article>
    </div>
  );
}

/** sessions/own.py MODES. */
const MODE_LABEL: Readonly<Record<string, string>> = labelTable(['read_only', 'workspace_write'] as const, (id) => i18next.t(`features:approval.mode.${id}`));
