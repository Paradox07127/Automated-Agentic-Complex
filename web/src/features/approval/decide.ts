// The requests behind an approval decision and a question's answer; the pages keep their own words and follow-up.
// Not in index.ts: the stack window reaches all of index, and GET /agent/interactions is a main-window route.
import { get, post, seg } from '../../bridge/agentd';
import { approvalDecision, interactionAnswer, type Approval, type Question, type WireInteraction } from '../../domain';

/** `mode` only goes with a dispatch card; `reason` only with a deny. */
export async function decide(item: Approval, decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string): Promise<void> {
  await post(`/approvals/${seg(item.id)}/decision`, approvalDecision(item, decision, mode, reason));
}

/** `resume`: the answer landed while another turn ran and waits for an explicit 继续 (interactions.py respond). */
export async function answer(q: Question, answers: Record<string, string[]>): Promise<{ resume?: () => Promise<void> }> {
  const reply = await post<WireInteraction & { resume_required?: boolean }>(`/agent/interactions/${seg(q.id)}/answer`, interactionAnswer(q, answers));
  if (!reply.resume_required) return {};
  return {
    resume: async () => {
      // A continue refused as busy has still moved the revision on (claimed, then settled back).
      const now = (await get<{ requests: WireInteraction[] }>('/agent/interactions')).requests.find((r) => r.request_id === q.id);
      if (!now) throw { code: 'interaction_version_changed' };
      await post(`/agent/interactions/${seg(q.id)}/continue`, { expected_version: now.revision });
    },
  };
}
