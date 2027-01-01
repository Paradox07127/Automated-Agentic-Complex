import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AGENT_NAME, formatRemaining, isUrgent, type Approval, type ApprovalDispatch } from '../../domain';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { Btn, Fraction, StatusTag, useCountdown } from '../../ui';
import type { Verdict } from './approvalView';
import { CmdBlock } from './CmdBlock';
import { dangerRuleText } from './dangerRule';
import { DiffPreview } from './DiffPreview';
import { answerBy, useLeftUntil } from './pending';
import { useSessionScope } from './useSessionScope';
import styles from './ApprovalCard.module.css';
import bar from './DecisionBar.module.css';

export interface ApprovalCardProps {
  approval: Approval;
  position?: { index: number; total: number };
  /** Why 会话 ↗ is off. */
  sessionReason?: string;
  /** `mode` only for a dispatch, `reason` only for a deny. */
  onDecide?: (decision: Verdict, mode?: string, reason?: string) => void;
  onOpenSession?: () => void;
  onOpenTimeline?: () => void;
  /** A decision is on its way: the card takes no other. */
  busy?: boolean;
}

/** How long a dangerous 批准 stays 确认批准 waiting for the second press. */
export const CONFIRM_MS = 4000;

/** A second press sooner than this after the first is the rest of a double press: no confirmation, and no 批准 of a card that just took the place of another. */
export const DOUBLE_CLICK_MS = 400;

/** 「（n 秒）」 after 确认批准, left out of the button's name. */
function ConfirmLeft() {
  const { t } = useTranslation('features');
  const left = useCountdown(CONFIRM_MS / 1000);
  return <span aria-hidden="true">{t('approval.confirmLeft', { seconds: Math.max(1, left!) })}</span>;
}

/** 批准 on every approval surface: a dangerous one first turns into 确认批准（n 秒）, and only a second press within CONFIRM_MS decides.
 *  `onKeyDown` goes on an element around the button: a held ⏎ clicks it again and again, and only its first press counts. */
export function useApprove(dangerous: boolean, decide: () => void) {
  const { t } = useTranslation(['features', 'common']);
  // When 批准 turned into 确认批准; null while it has not.
  const [armedAt, setArmedAt] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shownAt = useRef(performance.now());
  useEffect(() => () => clearTimeout(timer.current), []);
  const press = () => {
    if (!dangerous) {
      if (performance.now() - shownAt.current >= DOUBLE_CLICK_MS) decide();
      return;
    }
    const now = performance.now();
    // A machine that slept or was busy has not run the timer yet.
    if (armedAt === null || now - armedAt >= CONFIRM_MS) {
      clearTimeout(timer.current);
      setArmedAt(now);
      timer.current = setTimeout(() => setArmedAt(null), CONFIRM_MS);
    } else if (now - armedAt >= DOUBLE_CLICK_MS) {
      clearTimeout(timer.current);
      setArmedAt(null);
      decide();
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.repeat && e.key === 'Enter') e.preventDefault();
  };
  return { press, onKeyDown, name: armedAt !== null ? t('approval.confirmApprove') : t('common:actions.approve'), tail: armedAt !== null ? <ConfirmLeft key={armedAt} /> : null };
}

/** Where a dispatch's directory came from (services/work.py _folder). */
function cwdFrom(f: NonNullable<ApprovalDispatch['cwd_from']>): string {
  if (f.source === 'explicit') return i18next.t('features:approval.cwdFrom.explicit');
  if (f.source === 'focus') return i18next.t('features:approval.cwdFrom.focusSession', { session: f.display_session, state: f.state });
  return f.matched === 'project' ? i18next.t('features:approval.cwdFrom.project', { project: f.project ?? '' }) : i18next.t(`features:approval.cwdFrom.${f.matched}`);
}

/** 审批卡（主窗口，放在白纸上）：依次「详情 │ 拒绝 │ 批准」；危险时批准要按两次。 */
export function ApprovalCard({ approval, position, sessionReason, onDecide, onOpenSession, onOpenTimeline, busy = false }: ApprovalCardProps) {
  const { t } = useTranslation(['features', 'common']);
  const left = useLeftUntil(answerBy(approval));
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const detailsId = useId();
  const modeName = useId();
  const dispatch = approval.dispatch;
  const [mode, setMode] = useState(dispatch?.mode);
  const danger = approval.dangerous;
  const { allow: verdict, scope } = useSessionScope(approval);
  const approve = useApprove(danger, () => onDecide?.(verdict, mode));
  const allow = () => {
    if (!busy) approve.press();
  };
  const deny = () => {
    if (!busy) onDecide?.('deny', undefined, reason);
  };

  // Esc denies from anywhere in the card; ⏎ approves only when the card itself has focus.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') deny();
    else if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
    else if (!e.repeat) allow();
    e.preventDefault();
    e.stopPropagation();
  };
  const onReasonKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Enter') deny();
    else setOpen(false);
  };

  const rule = danger && approval.danger_rule;

  return (
    <div className={styles.wrap}>
      <article
        data-stub="ApprovalCard"
        className={styles.card}
        data-dangerous={danger || undefined}
        tabIndex={0}
        aria-label={t('approval.cardLabel', { title: approval.title })}
        onKeyDown={onKeyDown}
      >
        <header className={styles.head}>
          <h3 className={styles.title}>
            {danger && <span className={styles.dsq} aria-hidden="true">■{' '}</span>}
            {/* The command box shows the command the title repeats. */}
            {unmasked(approval.asks ?? ((approval.cmd && approval.tool) || approval.title))}
            {danger && <span className={styles.vh}>{t('approval.dangerSuffix')}</span>}
          </h3>
          {position && <Fraction value={position.index} total={position.total} />}
        </header>
        <p className={styles.src}>
          {!approval.cmd && <code>{approval.tool}</code>}
          <span className={styles.source} title={[approval.source, approval.display_session].filter(Boolean).join(' │ ')}>{approval.source}</span>
        </p>
        {rule && (
          <p className={styles.rule} title={rule}>
            {dangerRuleText(rule) === dangerRuleText('') ? dangerRuleText('') : t('approval.ruleLine', { rule: dangerRuleText(rule) })}
          </p>
        )}
        {approval.cmd && <CmdBlock cmd={unmasked(approval.cmd)} truncated={approval.summary_truncated} origLen={approval.orig_len} />}
        {approval.content_preview && <DiffPreview preview={approval.content_preview} truncated={approval.content_truncated} origLen={approval.content_len} />}
        {dispatch && (
          <>
            <p className={styles.meta}>
              <span>{t('approval.dispatchTo')}</span>
              <span className={styles.agent}>{AGENT_NAME[dispatch.target] ?? dispatch.target}</span>
            </p>
            <p className={styles.meta}>
              {t('approval.dir')} <code>{dispatch.cwd}</code>
              {dispatch.cwd_from && <span>{cwdFrom(dispatch.cwd_from)}</span>}
            </p>
            {dispatch.source === 'voice' && dispatch.utterance && (
              <p className={styles.meta}>
                <span>{t('approval.utterance')}</span>
                <span>{dispatch.utterance}</span>
              </p>
            )}
            {dispatch.modes.length > 1 && (
              <p className={styles.meta} role="radiogroup" aria-label={t('approval.runMode')}>
                {dispatch.modes.map((m) => (
                  <label key={m} className={styles.chk}>
                    <input type="radio" name={modeName} checked={mode === m} onChange={() => setMode(m)} />
                    {/* sessions/own.py MODES */}
                    {t(`approval.mode.${m as 'read_only' | 'workspace_write'}`)}
                  </label>
                ))}
              </p>
            )}
          </>
        )}
        {open && (
          <div id={detailsId} className={styles.details}>
            <p className={styles.meta}>
              {approval.cwd && (
                <span>
                  {t('approval.dir')} <code>{approval.cwd}</code>
                </span>
              )}
              {!approval.work && (
                <Btn variant="link" disabled={!onOpenSession || !!sessionReason} disabledReason={sessionReason ?? t('approval.noSession')} tip={t('approval.openSessionTip')} onClick={onOpenSession}>
                  {t('approval.sessionLink')}
                </Btn>
              )}
              <Btn variant="link" disabled={!onOpenTimeline} disabledReason={t('approval.noTurn')} tip={t('approval.openTurnTip')} onClick={onOpenTimeline}>
                {t('approval.timelineLink')}
              </Btn>
            </p>
            {!dispatch && (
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
            )}
          </div>
        )}
        {scope}
        {dispatch && <p className={styles.meta}>{t(dispatch.once ? 'approval.folderOnce' : 'approval.folderKept')}</p>}
        <div data-stub="DecisionBar" className={bar.bar} data-dangerous={danger || undefined}>
          <div className={bar.what}>
            <StatusTag state="awaiting_approval" />
            <span className={bar.meta}>
              <span role="timer" className={styles.left} data-urgent={isUrgent(left) || undefined}>
                {formatRemaining(left)}
              </span>
            </span>
          </div>
          <div className={bar.acts}>
            <Btn variant="secondary" size="sm" aria-expanded={open} aria-controls={open ? detailsId : undefined} onClick={() => setOpen(!open)}>
              {t('common:actions.details')}
            </Btn>
            <Btn variant="secondary" size="sm" disabled={busy} onClick={deny}>
              {t('common:actions.deny')}
            </Btn>
            <span data-approve="" className={bar.approve} onKeyDown={approve.onKeyDown}>
              <Btn variant={danger ? 'danger' : 'primary'} size="sm" loading={busy} onClick={allow}>
                {approve.name}
                {approve.tail}
              </Btn>
            </span>
          </div>
        </div>
      </article>
    </div>
  );
}
