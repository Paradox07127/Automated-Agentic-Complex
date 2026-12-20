// `agentd.*`: requests to agentd on the page's behalf and the `/feed` connection's state.
import { i18n } from '../../common/i18n.ts';
import { checkRequest, HandleRequired, rejected, RouteTable, swapHandles } from '../../common/routes.ts';
import { markNow } from '../../common/turn-marks.ts';
import { NotSentError } from '../agentd/client.ts';
import type { Ops, OpsContext } from './context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

/** The writes that change agentd's observation state, which the shell keeps for her wheel and the menu bar icon. */
const OBSERVATION_WRITES = new Set(['/observation/quiet', '/observation/meeting', '/observation/paused']);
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

/** agentd's 428 `confirm_required` (api/confirm_gate.py) as the native question to ask; null for any other reply. */
function confirmQuestion(status: number, json: unknown): string | null {
  const o = status === 428 ? asObject(json) : null;
  const ask = o?.error === 'confirm_required' ? asObject(o.confirm) : null;
  if (ask === null || typeof ask.summary !== 'string') return null;
  if (ask.kind === 'dangerous') return i18n.t('appCommon:stack.approveDangerous', { summary: ask.summary });
  return ask.kind === 'workspace_write' ? i18n.t('appCommon:stack.allowWorkspaceWrite', { prompt: ask.summary }) : null;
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
      const message = checked.method === 'POST' && route.startsWith('/conversations/') && route.endsWith('/messages');
      const submittedAt = markNow();
      const generation = page.generation;
      const send = (more: Record<string, string>) =>
        agentd.request(checked.method, checked.path, swapped.body, { ...extra, 'X-Surface': ctx.surface, ...more });
      let status: number, data: Buffer, declined = false;
      try {
        ({ status, body: data } = await send({}));
        // agentd asks for the user's gesture a decision from this surface needs; declined, nothing more goes out.
        const question = confirmQuestion(status, status === 428 ? parsed(data) : null);
        if (question !== null) {
          if (await ctx.confirm(question)) ({ status, body: data } = await send({ 'X-Native-Confirmed': '1' }));
          else declined = true;
        }
      } catch (e) {
        // Never sent, the page may send them again unless its document ended meanwhile; otherwise agentd may have taken them.
        for (const [handle, entry] of taken) {
          if (e instanceof NotSentError && page.generation === generation) page.picked.set(handle, entry);
          else entry.discard?.();
        }
        return rejected('offline', 'agentd is unreachable');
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
      if (checked.method === 'PUT' && OBSERVATION_WRITES.has(route) && status >= 200 && status < 300) ctx.observationChanged?.(route, json);
      const reply: Record<string, unknown> = { status, body: json };
      if (status < 200 || status >= 300) reply.error = agentdError(status, json);
      return reply;
    },
    'agentd.connection': () => ctx.store?.connection ?? 'offline',
  };
}
