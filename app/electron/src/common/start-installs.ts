// The one owner of component downloads: what a choice that is on needs, begun at the app's start without asking, and what a page asked
// for, with the settings that wait for it. An ask is kept on disk until its install ended, so the next start goes on with it.
import type { AgentdApi } from './c6.ts';
import type { SettingValue } from './settings.ts';
import { CARD_TABLE, MOCAP_SERVICE, offerOf, RUNNING, type StartInstalls, VOICE_ENGINE, type WireComponentJob, type WireComponents } from '../../../../protocol/ui-bridge/components.mts';

const POLL_MS = 1000;

/** What pages asked for and is not installed yet: config.json values to save after it, by component. */
export type InstallWishes = Record<string, Record<string, SettingValue>>;

export interface Installs {
  /** Once an agentd runs; `live` is false when that one has ended, whose downloads the next run begins again. */
  run(live: () => boolean): Promise<void>;
  install(id: string, values: Record<string, SettingValue>): void;
  /** False when its install had ended. */
  cancel(id: string): Promise<boolean>;
  /** False when the store has none. */
  remove(id: string): Promise<boolean>;
  /** The window that showed the failures is gone. */
  told(): void;
}

export function startInstalls(o: {
  agentd: Pick<AgentdApi, 'json'>;
  /** The components agentd launches with; null outside a packaged app. */
  used(): readonly { id: string; version: string }[] | null;
  /** config.json's values by key. */
  saved(): Record<string, SettingValue>;
  save(values: Record<string, SettingValue>): void;
  wishes: { read(): InstallWishes; write(wishes: InstallWishes): void };
  wait(ms: number): Promise<void>;
  changed(installs: StartInstalls): void;
  /** Starts agentd again with what was installed. */
  restart(): void;
  log(line: string): void;
}): Installs {
  const wishes = o.wishes.read();
  let needed: string[] = [], under: StartInstalls = {}, live = () => false, restartDue = false;
  /** Not begun again in this launch: why, null once canceled, removed or told. */
  const ended = new Map<string, StartInstalls[string] | null>();
  /** Installs this agentd took. */
  const begun = new Set<string>();
  let turn: object | null = null;

  const wanted = () => [...new Set([...needed.filter((id) => !ended.has(id)), ...Object.keys(wishes)])];
  const tell = () => o.changed({ ...Object.fromEntries([...ended].filter((e): e is [string, StartInstalls[string]] => e[1] !== null)), ...under });
  const drop = (id: string) => {
    if (!(id in wishes)) return;
    delete wishes[id];
    o.wishes.write(wishes);
  };
  const end = (id: string, why: StartInstalls[string] | null) => {
    ended.set(id, why);
    begun.delete(id);
    drop(id);
  };
  const ask = async (method: string, path: string, json?: unknown) => {
    const { status, body } = await o.agentd.json(method, path, json);
    return { status, body: body as unknown as WireComponents };
  };
  const unused = (id: string, version?: string) => id !== MOCAP_SERVICE && o.used()?.some((c) => c.id === id && c.version === version) === false;

  /** Saves what waited for `done` and restarts agentd, once for all of them. */
  const finish = (done: Map<string, WireComponentJob>) => {
    const values: Record<string, SettingValue> = Object.assign({}, ...[...done.keys()].map((id) => wishes[id]));
    const restart = restartDue || Object.keys(values).length > 0 || [...done].some(([id, job]) => unused(id, job.version));
    try {
      if (Object.keys(values).length > 0) o.save(values);
    } catch (e) {
      o.log(`components installed, their settings not saved: ${String(e)}`);
      for (const [id, job] of done) end(id, { ...job, state: 'failed', reason: 'error:save' });
      under = {};
      return tell();
    }
    for (const id of done.keys()) drop(id);
    if (!restart) under = {};
    tell();
    restartDue = false;
    if (restart) o.restart();
  };

  const follow = async (alive: () => boolean) => {
    const mine = turn = {};
    for (;;) {
      let body = (await ask('GET', '/components').catch(() => null))?.body;
      // A stored copy the app does not launch with does not fit it: the same one would come again.
      for (const id of needed) if (!(id in wishes) && !begun.has(id) && body?.store.installed.some((c) => c.id === id && !c.broken)) ended.set(id, null);
      if (body?.index.url_set && wanted().some((id) => !begun.has(id) && !offerOf(body!, id))) {
        body = (await ask('POST', '/components/refresh').catch(() => null))?.body;
      }
      if (!alive() || turn !== mine) return;
      if (body) {
        const now: StartInstalls = {}, done = new Map<string, WireComponentJob>(), seen = wanted();
        for (const id of seen) {
          const job = body.jobs.find((j) => j.id === id), offer = offerOf(body, id);
          const at: WireComponentJob = { id, version: offer?.version ?? '', op: 'install', state: 'downloading', fraction: null, reason: null };
          if (begun.has(id)) {
            if (!job || job.state === 'failed') end(id, job ?? null);
            else if (job.state === 'done') done.set(id, job);
            else now[id] = job;
            continue;
          }
          const stored = body.store.installed.find((c) => c.id === id && !c.broken);
          if (job && RUNNING.has(job.state)) {
            begun.add(id);
            now[id] = job;
          } else if (stored && (!offer || offer.version === stored.version)) done.set(id, { ...at, version: stored.version, state: 'done' });
          else if (!offer) end(id, body.index);
          else {
            const taken = await ask('POST', '/components/install', { id, version: offer.version }).catch(() => null);
            if (!alive() || turn !== mine) return;
            // Canceled while agentd was asked.
            if (!wanted().includes(id)) {
              void ask('POST', '/components/cancel', { id }).catch(() => {});
              continue;
            }
            // Not taken: an install canceled just before is still ending, and the next read asks again.
            if (taken?.status === 202) begun.add(id);
            now[id] = (taken?.status === 202 && taken.body.jobs.find((j) => j.id === id)) || at;
          }
        }
        under = { ...now, ...Object.fromEntries([...done].map(([id, job]) => [id, { ...job, state: 'installing' as const, fraction: null }])) };
        // A restart ends every download, so it waits for the last one.
        if (Object.keys(now).length === 0 && wanted().every((id) => seen.includes(id))) {
          turn = null;
          return finish(done);
        }
        tell();
      }
      await o.wait(POLL_MS);
    }
  };

  return {
    async run(alive) {
      live = alive;
      begun.clear();
      under = {};
      const used = o.used(), saved = o.saved();
      for (const { id } of used ?? []) ended.delete(id);
      needed = used === null ? [] : [...(saved['plugins.voice'] === true && saved.voice_provider === 'gsv_cpp' ? [VOICE_ENGINE] : []),
        ...(saved['plugins.card_game'] === true ? [CARD_TABLE] : [])].filter((id) => !used.some((c) => c.id === id));
      if (wanted().length === 0) return tell();
      await follow(alive);
    },
    install(id, values) {
      ended.delete(id);
      begun.delete(id);
      wishes[id] = values;
      o.wishes.write(wishes);
      under = { ...under, [id]: { id, version: '', op: 'install', state: 'downloading', fraction: null, reason: null } };
      tell();
      if (turn === null && live()) void follow(live);
    },
    async cancel(id) {
      const { status } = await ask('POST', '/components/cancel', { id });
      // Ended first: what waited for it is being saved.
      if (status !== 200 && begun.has(id)) return false;
      end(id, null);
      const { [id]: _gone, ...rest } = under;
      under = rest;
      tell();
      return true;
    },
    async remove(id) {
      const used = o.used()?.find((c) => c.id === id);
      const { status } = await ask('POST', '/components/remove', { id });
      if (status !== 200) return false;
      end(id, null);
      if (used && id !== MOCAP_SERVICE) {
        if (turn === null) o.restart();
        else restartDue = true;
      }
      return true;
    },
    told() {
      for (const id of ended.keys()) ended.set(id, null);
      tell();
    },
  };
}
