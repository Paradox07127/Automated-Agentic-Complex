// `agentd.*`: requests to agentd on the page's behalf and the `/feed` connection's state.
import { utimesSync } from 'node:fs';
import { checkRequest, type HandleRequired, rejected, RouteTable, swapHandles } from '../../common/routes.ts';
import { parseJson } from '../../common/json.ts';
import { markNow } from '../../common/turn-marks.ts';
import { NotSentError, TimedOutError } from '../agentd/client.ts';
import type { PageOps, OpsContext } from './context.ts';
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

export function agentdOps(ctx: OpsContext): PageOps {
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
      let status: number, data: Buffer;
      try {
        ({ status, body: data } = await agentd.request(checked.method, checked.path, swapped.body, { ...extra, 'X-Surface': ctx.surface }));
      } catch (e) {
        // Never sent, they go back; otherwise (a timeout too) agentd may have taken them and read a pasted file until its
        // scope ends: dropOldPasted removes it by age.
        if (e instanceof NotSentError) giveBack();
        return e instanceof TimedOutError ? rejected('timeout', 'agentd did not answer in time') : rejected('offline', 'agentd is unreachable');
      }
      const ok = status >= 200 && status < 300;
      if (!ok) giveBack();
      const json = parseJson(data.toString('utf8'));
      if (message) ctx.turnMarks?.acceptedBody(status, asObject(json), submittedAt);
      return { status, body: json, ...(!ok && { error: agentdError(status, json) }) };
    },
    'agentd.connection': () => ctx.store?.connection ?? 'offline',
  };
}
