// `agentd.*`: requests to agentd on the page's behalf and the `/feed` connection's state.
import { utimesSync } from 'node:fs';
import { i18n } from '../../common/i18n.ts';
import { checkRequest, HandleRequired, rejected, RouteTable, swapHandles } from '../../common/routes.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';
import { markNow } from '../../common/turn-marks.ts';
import { NotSentError, TimedOutError } from '../agentd/client.ts';
import type { Ops, OpsContext } from './context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

// agentd's IDEMPOTENCY_KEY_MAX bytes; printable ASCII, so no key can end the header line.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/u;

/** The headers a page may send: none, or only an Idempotency-Key agentd takes; null for anything else. */
function pageHeaders(headers: unknown): Record<string, string> | null {
  if (headers == null) return {};
  const o = asObject(headers);
  if (o === null || Object.keys(o).join() !== 'Idempotency-Key') return null;
  const key = o['Idempotency-Key'];
  return typeof key === 'string' && IDEMPOTENCY_KEY.test(key) ? { 'Idempotency-Key': key } : null;
}

/** The reply as JSON, null when it is not. */
function parsed(data: Buffer): unknown {
  try {
    return JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
}

/** agentd's 428 `confirm_required` (api/confirm_gate.py) as the native question to ask, and whether the user's recent
 *  gesture may stand for it (workspace_write); null for any other reply. */
function confirmQuestion(status: number, json: unknown): { text: string; gesture: boolean } | null {
  const o = status === 428 ? asObject(json) : null;
  const ask = o?.error === 'confirm_required' ? asObject(o.confirm) : null;
  if (ask === null || typeof ask.summary !== 'string') return null;
  if (ask.kind === 'dangerous') return { text: i18n.t('appCommon:stack.approveDangerous', { summary: ask.summary }), gesture: false };
  return ask.kind === 'workspace_write'
    ? { text: i18n.t('appCommon:stack.allowWorkspaceWrite', { prompt: ask.summary }), gesture: true } : null;
}

/** The ended approvals' decision routes remembered, for a 428 whose approval ended before its dialog opened. */
const ENDED_KEPT = 256;

/** The native confirmations up for agentd's 428s, one per decision route, closed when their approval ends: agentd takes it
 *  back, or it is decided elsewhere. */
export class ApprovalDialogs {
  private readonly open = new Map<string, AbortController>();
  private readonly ended = new Set<string>();

  /** True only for a yes to the dialog `show` opens while agentd still holds the approval; another ask for a route whose
   *  dialog is up, or whose approval has ended, opens none and is false. */
  async ask(route: string, show: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    if (this.open.has(route) || this.ended.has(route)) return false;
    const controller = new AbortController();
    this.open.set(route, controller);
    try {
      return await show(controller.signal) && !controller.signal.aborted;
    } finally {
      this.open.delete(route);
    }
  }

  /** `/feed`: an approval card past `opened` (decided or retired) or an exact-call approval past `pending` (answered,
   *  expired, dismissed…) closes the dialog asking for it, and opens none later. */
  readonly receive = (e: StreamEvent): void => {
    const o = asObject(parseJson(e.data));
    const id = typeof o?.request_id === 'string' ? o.request_id : null;
    if (id === null) return;
    const route = e.event === 'approval' && o!.action !== 'opened' ? `/approvals/${id}/decision`
      : e.event === 'agent_interaction' && o!.kind === 'approval' && o!.state !== 'pending' ? `/agent/interactions/${id}/answer` : null;
    if (route === null) return;
    this.ended.add(route);
    if (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.values().next().value!);
    this.open.get(route)?.abort();
  };
}

/** The app's one: every surface's decisions share it. */
export const approvalDialogs = new ApprovalDialogs();

export function agentdOps(ctx: OpsContext): Ops {
  const table = new RouteTable(ctx.routes);
  return {
    /** protocol.ts `AgentdResponse`; a request the bridge does not send has status 0 and an error. */
    'agentd.request': async ([method, path, body, headers], page) => {
      const checked = checkRequest(table, ctx.surface, method, path, body);
      if (!checked.ok) return checked.reply;
      const extra = pageHeaders(headers);
      if (extra === null) return rejected('invalid_headers', 'only an Idempotency-Key');
      const route = checked.path.split('?')[0]!;
      let swapped: ReturnType<typeof swapHandles>;
      try {
        swapped = swapHandles(checked.method, checked.route.path, checked.body, page.picked, ctx.dropped ?? undefined);
      } catch (e) {
        return rejected('handle_required', e instanceof HandleRequired ? e.field : '');
      }
      if (checked.route.class === 'confirm_native' && !(await ctx.confirm(`${checked.method} ${route}`))) {
        return rejected('declined', `${checked.method} ${route}`);
      }
      // Out of `picked` while the request is out, so no other request sends them too; one sent meanwhile went already.
      if ([...swapped.used].some((handle) => !page.picked.has(handle))) return rejected('handle_required', '');
      const taken = [...swapped.used].map((handle) => [handle, page.picked.get(handle)!] as const);
      for (const [handle] of taken) page.picked.delete(handle);
      const agentd = ctx.agentd;
      if (!agentd) {
        for (const [, entry] of taken) entry.discard?.();
        return rejected('offline', 'agentd is unreachable');
      }
      // A pasted copy (the only entry with `discard`) is read until the scope this request may make expires: dropOldPasted
      // counts its age from now. Not renewed, it still goes; agentd answers for a file that is gone.
      const now = new Date();
      for (const [, entry] of taken) {
        if (!entry.discard) continue;
        try {
          utimesSync(entry.path, now, now);
        } catch (e) {
          ctx.log(`pasted file age not renewed: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
        }
      }
      const message = checked.method === 'POST' && route.startsWith('/conversations/') && route.endsWith('/messages');
      const submittedAt = markNow();
      const generation = page.generation;
      const send = (more: Record<string, string>) =>
        agentd.request(checked.method, checked.path, swapped.body, { ...extra, 'X-Surface': ctx.surface, ...more });
      let status: number, data: Buffer, declined = false;
      try {
        ({ status, body: data } = await send({}));
        // agentd asks for the user's gesture a decision from this surface needs: a recent click or key on the card is one
        // for workspace_write, else the native dialog; declined, nothing more goes out.
        const question = confirmQuestion(status, status === 428 ? parsed(data) : null);
        if (question !== null) {
          if ((question.gesture && ctx.gestured?.(page) === true)
            || await approvalDialogs.ask(route, (signal) => ctx.confirm(question.text, signal))) {
            ({ status, body: data } = await send({ 'X-Native-Confirmed': '1' }));
          }
          else declined = true;
        }
      } catch (e) {
        // Never sent, the page may send them again unless its document ended meanwhile; otherwise (a timeout too) agentd may
        // have taken them and read a pasted file until its scope ends: dropOldPasted removes it by age.
        for (const [handle, entry] of taken) {
          if (!(e instanceof NotSentError)) continue;
          if (page.generation === generation) page.picked.set(handle, entry);
          else entry.discard?.();
        }
        return e instanceof TimedOutError ? rejected('timeout', 'agentd did not answer in time') : rejected('offline', 'agentd is unreachable');
      }
      if (status < 200 || status >= 300) {
        // Keep handles and pasted files on 4xx/5xx so the user can retry while the document stays open.
        for (const [handle, entry] of taken) {
          if (page.generation === generation) page.picked.set(handle, entry);
          else entry.discard?.();
        }
      }
      if (declined) return rejected('declined', `${checked.method} ${route}`);
      const json = parsed(data);
      if (message) {
        ctx.turnMarks?.acceptedBody(status, asObject(json),
          submittedAt);
      }
      const reply: Record<string, unknown> = { status, body: json };
      if (status < 200 || status >= 300) reply.error = agentdError(status, json);
      return reply;
    },
    'agentd.connection': () => ctx.store?.connection ?? 'offline',
  };
}
