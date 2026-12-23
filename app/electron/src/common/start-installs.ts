// What a choice that is on needs and the app has no copy of, downloaded at the app's start without asking; and agentd started
// again with every component installed or removed, whoever asked.
import type { AgentdApi } from './c6.ts';
import type { SettingValue } from './settings.ts';
import { isObject, parseJson } from './json.ts';
import { CARD_TABLE, offerOf, MOCAP_SERVICE, RUNNING, type StartInstalls, VOICE_ENGINE, type WireComponents } from '../../../../protocol/ui-bridge/components.mts';

const POLL_MS = 1000;

export function startInstalls(o: {
  agentd: Pick<AgentdApi, 'json'>;
  /** The components agentd launches with; null outside a packaged app. */
  used(): readonly { id: string }[] | null;
  /** config.json's values by key. */
  saved(): Record<string, SettingValue>;
  wait(ms: number): Promise<void>;
  changed(installs: StartInstalls): void;
  restart(id: string): void;
}): { run(live: () => boolean): Promise<void>; told(): void; ended(data: string): void } {
  /** Installed or removed since agentd started. */
  let due: string | null = null;
  /** Not begun again in this launch: why, null once canceled or told. */
  const ended = new Map<string, StartInstalls[string] | null>();
  const tell = (under: StartInstalls = {}) =>
    o.changed({ ...Object.fromEntries([...ended].filter((e): e is [string, StartInstalls[string]] => e[1] !== null)), ...under });
  const ask = async (method: string, path: string, json?: unknown) => (await o.agentd.json(method, path, json)).body as unknown as WireComponents;
  return {
    /** Once an agentd runs; `live` is false when that one has ended, whose downloads the next run begins again. */
    async run(live) {
      due = null;
      const used = o.used(), saved = o.saved();
      if (used === null) return;
      for (const { id } of used) ended.delete(id);
      const needed = [...(saved['plugins.voice'] === true && saved.voice_provider === 'gsv_cpp' ? [VOICE_ENGINE] : []),
        ...(saved['plugins.card_game'] === true ? [CARD_TABLE] : [])].filter((id) => !used.some((c) => c.id === id) && !ended.has(id));
      if (needed.length === 0) return tell();
      let body = await ask('GET', '/components');
      // A stored copy the app does not launch with does not fit it: the same one would come again.
      const wanted = needed.filter((id) => !body.store.installed.some((c) => c.id === id && !c.broken));
      if (body.index.url_set && wanted.some((id) => !offerOf(body, id))) body = await ask('POST', '/components/refresh');
      for (const id of wanted) {
        const offer = offerOf(body, id);
        if (offer) await ask('POST', '/components/install', { id, version: offer.version });
        else ended.set(id, body.index);
      }
      for (;;) {
        body = await ask('GET', '/components');
        if (!live()) return;
        const under: StartInstalls = {};
        for (const id of wanted.filter((x) => !ended.has(x))) {
          const job = body.jobs.find((j) => j.id === id);
          if (!job || job.state === 'failed') ended.set(id, job ?? null);
          else under[id] = job.state === 'done' ? { ...job, state: 'installing', fraction: null } : job;
        }
        tell(under);
        if (!body.jobs.some((j) => RUNNING.has(j.state))) return;
        await o.wait(POLL_MS);
      }
    },
    /** agentd's `components_changed`. A restart ends every download, so it waits for the last; the mocap service is started when used. */
    ended(data) {
      const e = parseJson(data);
      if (!isObject(e)) return;
      if (e.changed === true && e.id !== MOCAP_SERVICE) due = String(e.id);
      if (due === null || e.running === true) return;
      o.restart(due);
      due = null;
    },
    /** The window that showed the failures is gone. */
    told() {
      for (const id of ended.keys()) ended.set(id, null);
      tell();
    },
  };
}
