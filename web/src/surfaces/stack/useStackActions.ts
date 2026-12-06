// Carries out card and key actions through the bridge; every action ends in a visible change or toast.
import { getBridge, type StackDecision } from '../../bridge';
import { revealText } from '../../bridge/platformText';
import { AgentdCallError, call } from '../../bridge/agentd';
import { completeReminder, snoozeReminder } from '../../data/reminders';
import { navRoute } from '../../shell/nav';
import { formatClock, type Severity } from '../../domain';
import { failureText } from '../../domain/errorText';
import type { CardAction } from './actions';
import { isStackApproval, type StackCard } from './model';

export interface StackToast {
  text: string;
  tone: Severity;
  action?: { label: string; onClick: () => void };
}

export interface StackUi {
  toast: (t: StackToast | null) => void;
}

/** Native rejects with `declined` when the user said no to its confirm dialog. */
export const DECLINED_TOAST = '未确认，该决定未发送';
/** Native rejects with `partial` when the reject went through but the note's resume / continue did not. */
const PARTIAL_REJECT = '已驳回当前版本，但补充要求未能送达';

/** Reply code the native shim puts on a rejected op (`stale`, `partial`, `offline` …). */
const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

/** `cardOf` reads the stack's current card by id. */
export function useStackActions(ui: StackUi, cardOf: (id: string) => StackCard | undefined) {
  const bridge = getBridge();
  const say = (text: string, tone: Severity = 'neutral') => ui.toast({ text, tone });
  const notSent = (e: unknown) => say(codeOf(e) === 'declined' ? DECLINED_TOAST : `没能送达：${e instanceof Error ? e.message : String(e)}`, 'danger');

  /** A card agentd already settled elsewhere (`stale`, 404, 409) needs no word. */
  const send = async (id: string, decision: StackDecision, confirmed = false) => {
    try {
      await (confirmed ? bridge.stack.decide(id, decision, { confirmed: true }) : bridge.stack.decide(id, decision));
    } catch (e) {
      const code = codeOf(e);
      if (code === 'stale' || e instanceof AgentdCallError && (e.status === 404 || e.status === 409)) return;
      if (code === 'partial') return say(PARTIAL_REJECT, 'warning');
      notSent(e);
    }
  };

  /** A reminder's 延后 or 完成 agentd refused (or the bridge did not send); the card stays. */
  const reminderFailed = (e: unknown, lead: string) => {
    const f = e instanceof AgentdCallError ? { status: e.status, code: e.code, detail: e.detail ?? null } : { status: 0 };
    say(`${lead}：${failureText(f).text}`, 'danger');
  };

  /** The reminder is settled in agentd: it leaves for history on native's stack. */
  const reminderSettled = (id: string) => void bridge.stack.collapse(id).catch(() => {});

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide': {
        const decision: StackDecision = { kind: 'approval', verdict: a.decision, generation: a.generation, ...(a.mode ? { mode: a.mode } : {}) };
        // Only stale settles the card; anything else leaves the approval live in agentd and its buttons here.
        (a.confirmed ? bridge.stack.decide(a.id, decision, { confirmed: true }) : bridge.stack.decide(a.id, decision)).catch((e: unknown) => {
          if (codeOf(e) !== 'stale') notSent(e);
        });
        return;
      }
      case 'answer': {
        const card = cardOf(a.id);
        const confirmed = !!card && isStackApproval(card) && a.confirmed === true;
        return void send(a.id, { kind: 'answer', expected_version: a.expected_version, answers: a.answers }, confirmed);
      }
      case 'cancel-question':
        return void send(a.id, { kind: 'cancel-question', expected_version: a.expected_version });
      case 'accept':
        return void send(a.id, { kind: 'accept', task_id: a.task_id, delivery_id: a.delivery_id, expected_revision: a.expected_revision, generation: a.generation });
      case 'reject':
        return void send(a.id, { kind: 'reject', task_id: a.task_id, delivery_id: a.delivery_id, expected_revision: a.expected_revision, generation: a.generation, note: a.note });
      case 'collapse':
        return void bridge.stack.collapse(a.id).catch(() => {});
      case 'dismiss':
      case 'archive': {
        // Native moves an archived error, notice or delivery to its own history, so it is not pushed again.
        const kind = cardOf(a.id)?.kind;
        if (kind === 'error' || kind === 'notice' || kind === 'delivery') void bridge.stack.collapse(a.id).catch(() => {});
        return;
      }
      case 'download':
        return void send(a.id, { kind: 'download' });
      case 'snooze':
        snoozeReminder(a.commitment, a.minutes).then(
          (due) => {
            const until = formatClock(due * 1000);
            reminderSettled(a.id);
            say(`已延后 ${a.minutes === 60 ? '1 小时' : `${a.minutes} 分钟`} │ ${until} 再提醒`);
          },
          (e: unknown) => reminderFailed(e, '没能延后提醒'),
        );
        return;
      case 'complete':
        completeReminder(a.commitment).then(
          () => reminderSettled(a.id),
          (e: unknown) => reminderFailed(e, '没能完成提醒'),
        );
        return;
      case 'open':
        say(a.message);
        return bridge.window.openMain(navRoute(a.to));
      case 'jump-terminal':
        Promise.resolve(bridge.open.jumpToSession(a.sessionId)).then(
          () => {
            say(`已跳转至终端 │ 会话 ${a.sessionId}`);
            void call('POST', '/desktop/sessions/seen', { session_id: a.sessionId }).catch(() => say('未能标记会话为已读', 'warning'));
          },
          (e: unknown) => say(`跳转终端失败：${e instanceof Error ? e.message : String(e)}`, 'danger'),
        );
        return;
      case 'open-session':
        bridge.open.jumpToSession(a.sessionId).then(
          () => {
            say(`已打开会话：${a.title}`);
            // agentd marks only a done or error row seen; running work is untouched.
            void call('POST', '/desktop/sessions/seen', { session_id: a.sessionId }).catch(() => say('未能标记为已读', 'warning'));
          },
          (e: unknown) => say(`打开会话失败：${e instanceof Error ? e.message : String(e)}`, 'danger'),
        );
        return;
      case 'copy':
        void bridge.clipboard.writeText(a.text);
        return say(`已复制：${a.text}`);
      case 'reveal':
        Promise.resolve(bridge.open.revealInFinder(a.path)).then(
          () => say(`${revealText('已在 Finder 中显示')}：${a.path.split(/[\\/]/).at(-1) ?? a.path}`),
          (e: unknown) => say(`无法定位文件：${e instanceof Error ? e.message : String(e)}`, 'danger'),
        );
        return;
      case 'run-in-terminal':
        if (bridge.capabilities.runInTerminal) {
          Promise.resolve(bridge.open.runInTerminal(a.command)).then(
            () => say(`已在终端运行命令：「${a.command}」`),
            (e: unknown) => {
              if (codeOf(e) !== 'declined') say(`终端运行失败：${e instanceof Error ? e.message : String(e)}`, 'danger');
            },
          );
          return;
        }
        void bridge.clipboard.writeText(a.command);
        return say(`已复制「${a.command}」 │ 请粘贴至终端运行`);
    }
  };

  return { act };
}
