import type { AgentdApi } from './c6.ts';
import { parseJson } from './json.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

type SayResult = { ok: true; line?: string; conversation?: string; cursor?: string; quiet?: boolean } | { ok: false; reason: 'agentd' } | { ok: false; reason: 'rejected'; detail: string } | { ok: false; reason: 'kernel' | 'rejected'; status: number; code?: string };

/** Resent once with the same Idempotency-Key, so agentd takes the line at most once; status 0 when it was not reached. */
export async function postSay(request: AgentdApi['text'], body: Record<string, unknown>):
  Promise<{ status: number; body: Record<string, unknown> | null }> {
  const headers = { 'Idempotency-Key': crypto.randomUUID() };
  let reply: { status: number; body: string };
  try {
    try {
      reply = await request('POST', '/say', body, headers);
    } catch {
      reply = await request('POST', '/say', body, headers);
    }
  } catch {
    return { status: 0, body: null };
  }
  return { status: reply.status, body: asObject(parseJson(reply.body)) };
}

/** Sends a page's `/say` request; agentd checks it. */
export async function say(line: Record<string, unknown>, request: AgentdApi['text'], log: (line: string) => void): Promise<SayResult> {
  const { status, body } = await postSay(request, { ...line, source: 'text' });
  log(`QUICKINPUT web say look=${line.look === true} status=${status}`);
  if (status === 0) return { ok: false, reason: 'agentd' };
  if (status === 202 && typeof body?.line_id === 'string')
    return { ok: true, line: body.line_id, ...(typeof body.conversation_id === 'string' && { conversation: body.conversation_id }),
      ...(typeof body.accepted_cursor === 'string' && { cursor: body.accepted_cursor }), ...(body.quiet === true && { quiet: true }) };
  if ((status === 200 || status === 202) && typeof body?.command === 'string') return { ok: true };
  // agentd names the chat kernel (`runtime`) only when that kernel is not ready.
  const reason = typeof body?.runtime === 'string' ? 'kernel' : 'rejected';
  return { ok: false, reason, status, ...(typeof body?.error === 'string' && { code: body.error }) };
}
