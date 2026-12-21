// `desktop.say`: 快速输入's send as agentd's
// `POST /say`. A refusal because the chat kernel is not ready is `kernel`, another refusal is `rejected`, each with
// agentd's status and error code for the page to put in words; no answer is `agentd`.
import { MAX_SAY } from '../../../../protocol/ui-bridge/desktop.mts';
import { BridgeFailure } from './bridge.ts';
import type { AgentdApi } from './c6.ts';
import type { LookTarget } from './screen-context.ts';
import { markNow, type TurnMarks } from './turn-marks.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

export interface SayRequest {
  text: string; attachWindow: boolean; noMemory: boolean; scopeId?: string; surface?: string;
  quote?: { text: string; app: string | null }; replyTo?: { kind: string; id: string }; lookWindow?: { windowId: number; pid: number };
  readUrl?: string;
}

export type SayResult = { ok: true } | { ok: false; reason: 'agentd' } | { ok: false; reason: 'rejected'; detail: string } | { ok: false; reason: 'kernel' | 'rejected'; status: number; code?: string };

const SURFACES = new Set(['quick_input', 'bubble_reply', 'thought_offer']);
const ARGS = '{text, attachWindow, noMemory?, scopeId?, surface?, quote?, replyTo?, lookWindow?, readUrl?}';

const sayable = (t: unknown): t is string => typeof t === 'string' && t.trim() !== '' && [...t.trim()].length <= MAX_SAY;
const whole = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;

export function parseSay(arg: unknown): SayRequest {
  const r = asObject(arg);
  const bad = () => new BridgeFailure('invalid_args', ARGS);
  if (!r || !sayable(r.text) || typeof r.attachWindow !== 'boolean' || (r.noMemory != null && typeof r.noMemory !== 'boolean')) throw bad();
  const out: SayRequest = { text: r.text, attachWindow: r.attachWindow, noMemory: r.noMemory === true };
  if (r.scopeId != null) {
    if (typeof r.scopeId !== 'string' || r.scopeId.length < 1 || r.scopeId.length > 128) throw bad();
    out.scopeId = r.scopeId;
  }
  if (r.surface != null) {
    if (typeof r.surface !== 'string' || !SURFACES.has(r.surface)) throw bad();
    out.surface = r.surface;
  }
  if (r.quote != null) {
    const q = asObject(r.quote);
    if (!q || !sayable(q.text) || !(q.app == null || typeof q.app === 'string')) throw bad();
    out.quote = { text: q.text, app: typeof q.app === 'string' ? q.app : null };
  }
  if (r.replyTo != null) {
    const t = asObject(r.replyTo);
    if (!t || (t.kind !== 'line' && t.kind !== 'thought') || typeof t.id !== 'string' || t.id === '') throw bad();
    out.replyTo = { kind: t.kind, id: t.id };
  }
  if (r.lookWindow != null) {
    const w = asObject(r.lookWindow);
    if (!w || !whole(w.windowId, 0xffff_ffff) || !whole(w.pid, 0x7fff_ffff)) throw bad();
    out.lookWindow = { windowId: w.windowId, pid: w.pid };
  }
  if (r.readUrl != null) {
    // agentd judges the address (`page_host`); 2048 is its longest URL.
    if (typeof r.readUrl !== 'string' || r.readUrl.length < 1 || r.readUrl.length > 2048) throw bad();
    out.readUrl = r.readUrl;
  }
  return out;
}

/** The window an `attachWindow` line goes with. */
type AttachedWindow = Extract<LookTarget, { window: unknown }>['window'];

/** postSay's body. */
function sayBody(r: SayRequest, attached?: AttachedWindow): Record<string, unknown> {
  const body: Record<string, unknown> = { text: r.text, source: 'text' };
  if (r.noMemory) body.no_memory = true;
  if (r.lookWindow) body.look_window = { window_id: r.lookWindow.windowId, pid: r.lookWindow.pid };
  else if (attached) Object.assign(body, { look: true, look_window: attached });
  if (r.scopeId !== undefined) body.scope_id = r.scopeId;
  if (r.surface !== undefined) body.surface = r.surface;
  if (r.quote) body.quote = { text: r.quote.text, app: r.quote.app };
  if (r.replyTo) body.reply_to = { kind: r.replyTo.kind, id: r.replyTo.id };
  if (r.readUrl !== undefined) body.read_url = r.readUrl;
  return body;
}

/** POST /say: one Idempotency-Key per say and one retry with it after a dropped connection, so agentd
 *  takes the line at most once. Status 0 when agentd could not be reached twice. */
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
  try {
    return { status: reply.status, body: asObject(JSON.parse(reply.body)) };
  } catch {
    return { status: reply.status, body: null };
  }
}

/** Sends `r` with the window `attached`; `log` gets the `QUICKINPUT web say` line, `marks` the line agentd took. */
export async function say(r: SayRequest, request: AgentdApi['text'], log: (line: string) => void, marks?: TurnMarks,
  attached?: AttachedWindow): Promise<SayResult> {
  const submitted = markNow();
  const { status, body } = await postSay(request, sayBody(r, attached));
  marks?.acceptedBody(status, body, submitted);
  log(`QUICKINPUT web say chars=${[...r.text].length} attach=${r.attachWindow} no_memory=${r.noMemory} status=${status}`);
  if (status === 0) return { ok: false, reason: 'agentd' };
  if ((status === 202 && typeof body?.line_id === 'string') || ((status === 200 || status === 202) && typeof body?.command === 'string')) {
    return { ok: true };
  }
  // turns.py names the chat kernel (`runtime`) only when that kernel is not ready.
  const reason = typeof body?.runtime === 'string' ? 'kernel' : 'rejected';
  return typeof body?.error === 'string' ? { ok: false, reason, status, code: body.error } : { ok: false, reason, status };
}
