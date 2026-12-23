import { AGENT_NAME, type Approval, type CardAction, type Question, type StackCard } from '../../domain';
import type { DesktopStackCard } from '../../bridge/protocol';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

export type Verdict = 'allow' | 'allow_session' | 'deny';

/** A broker approval card (`/approvals`), or a question card whose interaction is a role approval (`/agent/interactions`). */
export type ApprovalStackItem = Extract<StackCard, { kind: 'approval' }> | (Extract<StackCard, { kind: 'question' }> & { item: Question & { interaction_kind: 'approval' } });

export interface ApprovalView<A extends CardAction = CardAction> extends Pick<Approval, 'title' | 'source' | 'cmd' | 'dangerous' | 'danger_rule' | 'scope_ok' | 'since'> {
  /** A role approval's call preview. */
  previewText: string | null;
  /** Null: no deadline. */
  seconds_left: number | null;
  action: (verdict: Verdict) => A;
}

/** Native's own notices never are. */
export function isApprovalCard(card: StackCard | DesktopStackCard): card is ApprovalStackItem {
  return card.kind === 'approval' || (card.kind === 'question' && card.item.interaction_kind === 'approval');
}

export const agentName = (agent: string): string => AGENT_NAME[agent] ?? (agent || i18next.t('features:approval.session'));

/** ACP ToolKind, as the preview names the call. */
const CALL_KIND: Readonly<Record<string, string>> = labelTable(
  ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const,
  (id) => i18next.t(`features:approval.callKind.${id}`),
);

/** A harness call's arguments: its command when it is one, else every argument it passes. */
function callArguments(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'object') return String(raw);
  const { command } = raw as { command?: unknown };
  if (typeof command === 'string') return command;
  if (Array.isArray(command) && command.every((c) => typeof c === 'string')) return command.join(' ');
  return Object.keys(raw).length > 0 ? JSON.stringify(raw, null, 2) : null;
}

/** integration.py _harness_permission (`agent` asks to run a tool) or services/interactions.py approved() (agentd asks before
 *  its own tool, `raw_input` an object); null for any other preview. */
function callPreview(text: string): { agent?: string; title?: string | null; call: string | null } | null {
  let p: { source?: string; agent: string; title?: string | null; kind?: string | null; locations?: string[] | null; raw_input?: unknown };
  try {
    p = JSON.parse(text);
  } catch {
    return null;
  }
  if (p.source === 'agentd') {
    const lines = Object.entries(p.raw_input ?? {}).map(([k, v]) => i18next.t('features:approval.argLine', { key: k, value: typeof v === 'string' ? v : JSON.stringify(v) }));
    return { title: p.title, call: lines.join('\n') || null };
  }
  if (!['claude', 'codex', 'pi', 'acp_agent'].includes(p.source ?? '')) return null;
  const lines = [p.kind && i18next.t('features:approval.callKindLine', { kind: CALL_KIND[p.kind] ?? p.kind }), callArguments(p.raw_input), ...(p.locations ?? [])];
  return { agent: p.agent, title: p.title, call: lines.filter(Boolean).join('\n') || null };
}

/** A role approval; its answer names the option in agentd's reply language, which may differ from this page's. */
export function roleView(item: Question): ApprovalView<Extract<CardAction, { type: 'answer' }>> {
  // The verdict each option answers, in option order; agentd reads a row without it as allow / deny.
  const verdicts = item.approval_answers ?? ['allow', 'deny'];
  const call = callPreview(item.preview_text ?? '');
  return {
    title: call?.title || item.title || i18next.t('features:approval.titleFallback'),
    source: call?.agent ? i18next.t('features:approval.harnessOrigin', { agent: call.agent }) : item.source,
    previewText: call ? call.call : (item.preview_text ?? null),
    dangerous: item.dangerous ?? false,
    danger_rule: item.danger_rule ?? undefined,
    scope_ok: verdicts.includes('allow_session') && !item.danger_rule,
    since: item.since,
    seconds_left: item.seconds_left,
    action: (verdict) => {
      const at = verdicts.indexOf(verdict);
      const answers = Object.fromEntries(item.questions.map((q) => [q.id, [q.options[at]?.label ?? '']]));
      return { type: 'answer', id: item.id, expected_version: item.revision, answers };
    },
  };
}

export function approvalView(card: ApprovalStackItem): ApprovalView {
  if (card.kind === 'question') return roleView(card.item);
  const { item } = card;
  return { ...item, previewText: null, action: (decision) => ({ type: 'decide', id: item.id, decision, generation: item.generation }) };
}
