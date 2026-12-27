import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';

interface Watch {
  live: boolean;
  timeline: boolean;
  enabled: boolean | null;
  pending?: Promise<HelperAnswer<'input.actions'>>;
}

const watches = new WeakMap<HelperPort, Watch>();

export function actionsOn(helper: HelperPort) {
  const watch = watches.get(helper);
  return watch?.enabled === true && !watch.pending;
}

/** The helper can finish a stop after a later start. Only change its one switch after the previous answer. */
export async function watchActions(helper: HelperPort, owner: 'live' | 'timeline', on: boolean): Promise<HelperAnswer<'input.actions'>> {
  let watch = watches.get(helper);
  if (!watch) {
    watch = { live: false, timeline: false, enabled: false };
    watches.set(helper, watch);
  }
  watch[owner] = on;
  while (watch.pending) await watch.pending;
  const enabled = watch.live || watch.timeline;
  if (enabled === watch.enabled) return { ok: true, result: { watching: enabled } };
  watch.pending = helper.request('input.actions', { enabled });
  const reply = await watch.pending;
  watch.enabled = reply.ok ? enabled : null;
  watch.pending = undefined;
  return reply;
}
