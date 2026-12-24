import { post, seg } from '../../bridge/agentd';
import { approvalDecision, interactionAnswer, type Approval, type Question } from '../../domain';

/** `mode` only goes with a dispatch card; `reason` only with a deny. */
export async function decide(item: Approval, decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string): Promise<void> {
  await post(`/approvals/${seg(item.id)}/decision`, approvalDecision(item, decision, mode, reason));
}

/** A failure says why she could not go on: agentd keeps the answer, and the question comes back with it (`stuck`). */
export async function answer(q: Question, answers: Record<string, string[]>): Promise<void> {
  await post(`/agent/interactions/${seg(q.id)}/answer`, interactionAnswer(q, answers));
}
