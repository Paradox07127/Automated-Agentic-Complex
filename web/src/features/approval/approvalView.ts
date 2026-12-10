// One view of a stack approval, whether the broker (`/approvals`) or a role exact-call approval (`/agent/interactions` kind approval) asked.
import { AGENT_NAME, type Approval, type ApprovalDispatch, type ApprovalOutcome, type Question, type QuestionItem, type StackCard } from '../../domain';
import i18next, { tKey } from '../../i18n';
import { CANCEL_RECEIPT, type CardAction } from '../../surfaces/stack/actions';
import { labelTable } from '../labelTable';
// The shell's receipts: words exchanged with another process, not text this page shows in its own language.
import PROTOCOL from './protocolWords.json';

export type ApprovalVerdict = 'allow' | 'allow_session' | 'deny' | 'cancel';

/** A broker approval card, or a question card whose interaction is a role approval. */
export type ApprovalStackItem = Extract<StackCard, { kind: 'approval' }> | (Extract<StackCard, { kind: 'question' }> & { item: Question & { interaction_kind: 'approval' } });

export interface ApprovalView {
  id: string;
  source: 'broker' | 'exact_call';
  /** Empty for a role approval: its Tool line is hidden. */
  tool: string;
  /** "Codex · 修 HostLink 断线重连" style origin line. */
  origin: string;
  title: string;
  cmd: string | null;
  truncated: boolean;
  origLen: number | null;
  diff: string | null;
  cwd: string | null;
  /** Role approval's call preview, shown monospace. */
  previewText: string | null;
  dangerous: boolean;
  dangerRule: string | null;
  allowSession: boolean;
  sessionScope: { kind: string; detail: string } | null;
  dispatch: ApprovalDispatch | null;
  /** Null: no deadline. */
  windowS: number | null;
  /** Null: no countdown. */
  secondsLeft: number | null;
  since: number;
  outcome: ApprovalOutcome | null;
  /** What timing out means, after 「后果：」. */
  expiredNote: string;
  /** 会话 ↗ / 时间线 ↗ / 去终端. */
  links: boolean;
  /** Items of the ⋯ menu. */
  extra: Array<{ label: string; action: CardAction }>;
  /** Broker generation or interaction revision, whichever the decision must echo. */
  token: number;
  /** Null for a verdict this source does not offer. */
  action: (verdict: ApprovalVerdict, mode?: string) => CardAction | null;
}

export function isApprovalCard(card: StackCard): card is ApprovalStackItem {
  return card.kind === 'approval' || (card.kind === 'question' && card.item.interaction_kind === 'approval');
}

/** Receipts native and the stack write after a role approval; anything else is not an approval outcome. */
const RECEIPT_OUTCOME: Record<string, ApprovalOutcome['kind']> = {
  ...(PROTOCOL.receipts as Record<string, ApprovalOutcome['kind']>),
  [CANCEL_RECEIPT]: 'denied',
};

/** The receipt words above by their key in `approval.receiptText`. */
/** The receipt words above by their key in `approval.receiptText`. */
const RECEIPT_TEXT: Record<string, string> = { ...PROTOCOL.receiptText, [CANCEL_RECEIPT]: 'cancelledAsk' };

/** A receipt in the display language; a reason agentd wrote in its own words stays as written. */
export function receiptText(text: string): string {
  const key = RECEIPT_TEXT[text];
  return key ? tKey(`features:approval.receiptText.${key}`) : text;
}

function outcomeOfReceipt(receipt: string | undefined, at: number): ApprovalOutcome | null {
  const kind = receipt == null ? undefined : RECEIPT_OUTCOME[receipt];
  if (kind == null) return null;
  return kind === 'denied' || kind === 'elsewhere' ? { kind, at, text: receipt } : { kind, at };
}

/** Who a broker card's call came back to: a coding tool's own hook, a session agentd runs, or a dispatch agentd has not started. */
export type ApprovalOrigin = 'hook' | 'own' | 'dispatch';

export const approvalOrigin = (a: Pick<Approval, 'dispatch' | 'display_session'>): ApprovalOrigin =>
  a.dispatch ? 'dispatch' : a.display_session?.startsWith('own:') ? 'own' : 'hook';

/** What a broker card timing out means, after 「后果：」. */
export function expiredNote(origin: ApprovalOrigin, agent: string): string {
  if (origin === 'dispatch') return i18next.t('features:approval.expired.dispatch');
  if (origin === 'own') return i18next.t('features:approval.expired.own');
  return i18next.t('features:approval.expired.hook', { agent });
}

/** What 本对话都允许 lets through without asking again (approvals.py session_scope); null when agentd did not say. */
export function scopeLine(scope: { kind: string; detail: string | null } | null): string | null {
  if (!scope) return null;
  if (scope.kind === 'all_edits') return scope.detail ? i18next.t('features:approval.scope.allEditsAnd', { detail: scope.detail }) : i18next.t('features:approval.scope.allEdits');
  if (!scope.detail) return null;
  if (scope.kind === 'same_files') return i18next.t('features:approval.scope.sameFiles', { files: scope.detail.split('\n').filter(Boolean).join(i18next.t('features:shared.listSep')) });
  return i18next.t('features:approval.scope.other', { detail: scope.detail });
}

/** ACP ToolKind, as the preview names the call. */
const CALL_KIND: Readonly<Record<string, string>> = labelTable(
  ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const,
  (id) => i18next.t(`features:approval.callKind.${id}`),
);

/** A harness call's arguments: its command when it is one, else every argument it passes. */
function callArguments(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'object') return String(raw);
  const command = (raw as { command?: unknown }).command;
  if (typeof command === 'string') return command;
  if (Array.isArray(command) && command.every((c) => typeof c === 'string')) return command.join(' ');
  return Object.keys(raw).length > 0 ? JSON.stringify(raw, null, 2) : null;
}

/** integration.py _harness_permission preview: Claude Code, Codex, Pi or an ACP agent asking to run a tool; null for any other preview. */
function harnessPreview(text: string | undefined): { agent: string; title: string | null; call: string | null } | null {
  if (!text) return null;
  try {
    const p = JSON.parse(text) as { source?: unknown; agent?: unknown; title?: unknown; kind?: unknown; locations?: unknown; raw_input?: unknown };
    if (!(p.source === 'claude' || p.source === 'codex' || p.source === 'pi' || p.source === 'acp_agent') || typeof p.agent !== 'string') return null;
    const locations = Array.isArray(p.locations) ? p.locations.filter((l): l is string => typeof l === 'string') : [];
    const kind = typeof p.kind === 'string' && p.kind ? i18next.t('features:approval.callKindLine', { kind: CALL_KIND[p.kind] ?? p.kind }) : null;
    const lines = [kind, callArguments(p.raw_input), ...locations].filter((l): l is string => !!l);
    return { agent: p.agent, title: typeof p.title === 'string' && p.title ? p.title : null, call: lines.join('\n') || null };
  } catch {
    return null;
  }
}

/** services/interactions.py approved(): agentd asking once before its own tool; null for any other preview. */
function agentdPreview(text: string | undefined): { title: string | null; call: string | null } | null {
  if (!text) return null;
  try {
    const p = JSON.parse(text) as { source?: unknown; title?: unknown; raw_input?: unknown };
    if (p.source !== 'agentd') return null;
    const args = p.raw_input != null && typeof p.raw_input === 'object' ? Object.entries(p.raw_input) : [];
    const lines = args.map(([k, v]) => i18next.t('features:approval.argLine', { key: k, value: typeof v === 'string' ? v : JSON.stringify(v) }));
    return { title: typeof p.title === 'string' && p.title ? p.title : null, call: lines.join('\n') || null };
  } catch {
    return null;
  }
}

export function approvalView(card: ApprovalStackItem): ApprovalView {
  if (card.kind === 'approval') {
    const { item } = card;
    const agent = AGENT_NAME[item.agent] ?? (item.agent || i18next.t('features:approval.session'));
    return {
      id: item.id,
      source: 'broker',
      tool: item.tool,
      origin: item.source,
      title: item.title,
      cmd: item.cmd ?? null,
      truncated: item.summary_truncated === true,
      origLen: item.orig_len ?? null,
      diff: item.content_preview ?? null,
      cwd: item.cwd,
      previewText: null,
      dangerous: item.dangerous,
      dangerRule: item.danger_rule ?? null,
      allowSession: item.scope_ok === true && !item.dangerous,
      sessionScope: item.session_scope,
      dispatch: item.dispatch,
      windowS: item.window_s,
      secondsLeft: item.seconds_left,
      since: item.since,
      outcome: card.outcome ?? null,
      expiredNote: expiredNote(approvalOrigin(item), agent),
      links: true,
      extra: [],
      token: item.generation,
      action: (verdict, mode) =>
        verdict === 'cancel' ? null : { type: 'decide', id: card.id, decision: verdict, generation: item.generation, ...(mode ? { mode } : {}) },
    };
  }
  const { item } = card;
  // The verdict each option answers, in option order; agentd reads a row without it as allow / deny.
  const verdicts = item.approval_answers ?? ['allow', 'deny'];
  const allowSession = verdicts.includes('allow_session') && !item.dangerous && !item.danger_rule;
  // The option labels are in agentd's reply language, which may differ from this page's.
  const label = (q: QuestionItem, verdict: Exclude<ApprovalVerdict, 'cancel'>) => q.options[verdicts.indexOf(verdict)]?.label ?? '';
  const answer = (verdict: Exclude<ApprovalVerdict, 'cancel'>): CardAction => ({
    type: 'answer',
    id: card.id,
    expected_version: item.revision,
    answers: Object.fromEntries(item.questions.map((q) => [q.id, [label(q, verdict)]])),
    text: item.questions[0] ? label(item.questions[0], verdict) : '',
  });
  const cancel: CardAction = { type: 'cancel-question', id: card.id, expected_version: item.revision };
  const harness = harnessPreview(item.preview_text);
  const own = harness ? null : agentdPreview(item.preview_text);
  return {
    id: item.id,
    source: 'exact_call',
    tool: '',
    origin: harness ? i18next.t('features:approval.harnessOrigin', { agent: harness.agent }) : item.source,
    // The first question, as native and fromInteraction set it.
    title: harness?.title || own?.title || item.title || i18next.t('features:approval.titleFallback'),
    cmd: null,
    truncated: false,
    origLen: null,
    diff: null,
    cwd: null,
    previewText: harness ? harness.call : own ? own.call : (item.preview_text ?? null),
    // No verdict: not dangerous.
    dangerous: item.dangerous ?? false,
    dangerRule: item.danger_rule ?? null,
    allowSession,
    sessionScope: null,
    dispatch: null,
    windowS: item.expires_at == null ? null : (item.expires_at - item.since) / 1000,
    secondsLeft: item.seconds_left,
    since: item.since,
    // A receipt carries no decision time; the card's arrival stands in.
    outcome: card.outcome ?? outcomeOfReceipt(card.receipt, card.at),
    expiredNote: i18next.t('features:approval.notRun'),
    links: false,
    extra: [
      { label: i18next.t('features:approval.later'), action: { type: 'collapse', id: card.id } },
      { label: i18next.t('features:approval.cancelRequest'), action: cancel },
    ],
    token: item.revision,
    action: (verdict) => (verdict === 'allow' ? answer('allow') : verdict === 'deny' ? answer('deny') : verdict === 'cancel' ? cancel : verdict === 'allow_session' && allowSession ? answer('allow_session') : null),
  };
}

/** The Approval fields the card reads; windows may be null for a role approval. */
export type Fields = Pick<Approval, 'id' | 'title' | 'tool' | 'source' | 'cmd' | 'content_preview' | 'summary_truncated' | 'orig_len' | 'cwd' | 'dangerous' | 'danger_rule' | 'dispatch' | 'scope_ok' | 'session_scope' | 'since' | 'agent' | 'display_session'> & {
  window_s: number | null;
  seconds_left: number | null;
};

export const fieldsOf = (v: ApprovalView): Fields => ({
  id: v.id,
  title: v.title,
  tool: v.tool,
  source: v.origin,
  cmd: v.cmd ?? undefined,
  content_preview: v.diff ?? undefined,
  summary_truncated: v.truncated,
  orig_len: v.origLen ?? undefined,
  cwd: v.cwd,
  dangerous: v.dangerous,
  danger_rule: v.dangerRule ?? undefined,
  dispatch: v.dispatch,
  scope_ok: v.allowSession,
  session_scope: v.sessionScope,
  since: v.since,
  agent: '',
  display_session: null,
  window_s: v.windowS,
  seconds_left: v.secondsLeft,
});

/** Where a dispatch's directory came from (cwd_from), as the card states it. */
export function cwdFrom(d: ApprovalDispatch): string | null {
  const f = d.cwd_from;
  if (!f) return null;
  if (f.source === 'explicit') return i18next.t('features:approval.cwdFrom.explicit');
  if (f.source === 'focus') return i18next.t('features:approval.cwdFrom.focusSession', { session: f.display_session, state: f.state });
  return f.matched === 'project' ? i18next.t('features:approval.cwdFrom.project', { project: f.project ?? '' }) : AGENT_CWD[f.matched];
}

/** dispatch_tool.py _resolve_cwd: the directory the character gave, the focused session's, or the workspace. */
const AGENT_CWD = labelTable(['cwd', 'focus', 'workspace'] as const, (id) => i18next.t(`features:approval.cwdFrom.${id}`));
