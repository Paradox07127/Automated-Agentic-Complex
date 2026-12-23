// `agentd.*`: requests to agentd on the page's behalf and the `/feed` connection's state.
import { utimesSync } from 'node:fs';
import { i18n } from '../../common/i18n.ts';
import { checkRequest, type HandleRequired, rejected, RouteTable, swapHandles } from '../../common/routes.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';
import { markNow } from '../../common/turn-marks.ts';
import { NotSentError, TimedOutError } from '../agentd/client.ts';
import type { Ops, OpsContext } from './context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

// agentd's IDEMPOTENCY_KEY_MAX bytes; printable ASCII.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/u;

/** The headers a page may send: none, or only an Idempotency-Key agentd takes; null for anything else. */
function pageHeaders(headers: unknown): Record<string, string> | null {
  if (headers == null) return {};
  const o = asObject(headers);
  if (o === null || Object.keys(o).join() !== 'Idempotency-Key') return null;
  const key = o['Idempotency-Key'];
  return typeof key === 'string' && IDEMPOTENCY_KEY.test(key) ? { 'Idempotency-Key': key } : null;
}

/** agentd's 428 `confirm_required` (api/confirm_gate.py) as the native question to ask, and whether the user's recent
 *  gesture may stand for it (workspace_write); null for any other reply. */
function confirmQuestion(json: unknown): { text: string; gesture: boolean } | null {
  const o = asObject(json);
  const ask = o?.error === 'confirm_required' ? asObject(o.confirm) : null;
  if (typeof ask?.summary !== 'string') return null;
  if (ask.kind === 'dangerous') return { text: i18n.t('appCommon:stack.approveDangerous', { summary: ask.summary }), gesture: false };
  return ask.kind === 'workspace_write'
    ? { text: i18n.t('appCommon:stack.allowWorkspaceWrite', { prompt: ask.summary }), gesture: true } : null;
}

/** The native confirmations up for agentd's 428s, by decision route, and the routes whose approval ended; every surface's
 *  decisions share them. */
const dialogs = new Map<string, AbortController>();
const ended = new Set<string>();

/** True only for a yes to the dialog `show` opens while agentd still holds the approval; another ask for a route whose
 *  dialog is up, or whose approval has ended, opens none and is false. */
async function askOnce(route: string, show: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  if (dialogs.has(route) || ended.has(route)) return false;
  const controller = new AbortController();
  dialogs.set(route, controller);
  try {
    return await show(controller.signal) && !controller.signal.aborted;
  } finally {
    dialogs.delete(route);
  }
}

/** `/feed`: an approval card past `opened` or an exact-call approval past `pending` closes the dialog asking for it, and
 *  opens none later. */
export function closeEndedApproval(e: StreamEvent): void {
  if (e.event !== 'approval' && e.event !== 'agent_interaction') return;
  const o = asObject(parseJson(e.data)) ?? {};
  const route = e.event === 'approval' ? (o.action !== 'opened' ? `/approvals/${o.request_id}/decision` : null)
    : o.kind === 'approval' && o.state !== 'pending' ? `/agent/interactions/${o.request_id}/answer` : null;
  if (route === null) return;
  ended.add(route);
  dialogs.get(route)?.abort();
}

export function agentdOps(ctx: OpsContext): Ops {
  const table = new RouteTable(ctx.routes);
  return {
    /** protocol.ts `AgentdResponse`; a request the bridge does not send has status 0 and an error. */
    'agentd.request': async ([method, path, body, headers], page) => {
      const checked = checkRequest(table, ctx.surface, method, path, body);
      if (!checked.ok) return checked.reply;
      const extra = pageHeaders(headers);
      if (extra === null) return rejected('invalid_headers', 'only an Idempotency-Key');
      const agentd = ctx.agentd;
      if (!agentd) return rejected('offline', 'agentd is unreachable');
      const route = checked.path.split('?')[0]!;
      let swapped: ReturnType<typeof swapHandles>;
      try {
        swapped = swapHandles(checked.method, checked.route.path, checked.body, page.picked, ctx.dropped ?? undefined);
      } catch (e) {
        return rejected('handle_required', (e as HandleRequired).field);
      }
      if (checked.route.class === 'confirm_native' && !(await ctx.confirm(`${checked.method} ${route}`))) {
        return rejected('declined', `${checked.method} ${route}`);
      }
      // Out of `picked` while the request is out, so no other request sends them too; one sent meanwhile went already.
      if ([...swapped.used].some((handle) => !page.picked.has(handle))) return rejected('handle_required', '');
      const taken = [...swapped.used].map((handle) => [handle, page.picked.get(handle)!] as const);
      const generation = page.generation, now = new Date();
      for (const [handle, entry] of taken) {
        page.picked.delete(handle);
        if (!entry.discard) continue;
        // A pasted copy (the only entry with `discard`) is read until the scope this request may make expires: dropOldPasted
        // counts its age from now. Not renewed, it still goes; agentd answers for a file that is gone.
        try {
          utimesSync(entry.path, now, now);
        } catch (e) {
          ctx.log(`pasted file age not renewed: ${(e as NodeJS.ErrnoException).code}`);
        }
      }
      /** The page may send them again, unless its document ended meanwhile. */
      const giveBack = () => {
        for (const [handle, entry] of taken) {
          if (page.generation === generation) page.picked.set(handle, entry);
          else entry.discard?.();
        }
      };
      const message = checked.method === 'POST' && route.startsWith('/conversations/') && route.endsWith('/messages');
      const submittedAt = markNow();
      const send = (more: Record<string, string>) =>
        agentd.request(checked.method, checked.path, swapped.body, { ...extra, 'X-Surface': ctx.surface, ...more });
      let status: number, data: Buffer, declined = false;
      try {
        ({ status, body: data } = await send({}));
        // agentd asks for the user's gesture a decision from this surface needs: a recent click or key on the card is one
        // for workspace_write, else the native dialog; declined, nothing more goes out.
        const question = status === 428 ? confirmQuestion(parseJson(data.toString('utf8'))) : null;
        if (question !== null) {
          declined = !(question.gesture && ctx.gestured?.(page)) && !(await askOnce(route, (signal) => ctx.confirm(question.text, signal)));
          if (!declined) ({ status, body: data } = await send({ 'X-Native-Confirmed': '1' }));
        }
      } catch (e) {
        // Never sent, they go back; otherwise (a timeout too) agentd may have taken them and read a pasted file until its
        // scope ends: dropOldPasted removes it by age.
        if (e instanceof NotSentError) giveBack();
        return e instanceof TimedOutError ? rejected('timeout', 'agentd did not answer in time') : rejected('offline', 'agentd is unreachable');
      }
      const ok = status >= 200 && status < 300;
      if (!ok) giveBack();
      if (declined) return rejected('declined', `${checked.method} ${route}`);
      const json = parseJson(data.toString('utf8'));
      if (message) ctx.turnMarks?.acceptedBody(status, asObject(json), submittedAt);
      return { status, body: json, ...(!ok && { error: agentdError(status, json) }) };
    },
    'agentd.connection': () => ctx.store?.connection ?? 'offline',
  };
}
