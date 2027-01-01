// The one owner of component downloads: what a choice that is on needs, begun at the app's start without asking, and what a page asked
// for, with the settings that wait for it; and agentd started again with every component of its own installed or removed. An ask is kept
// on disk until its install ended, so the next start goes on with it.
import type { AgentdApi } from './c6.ts';
import { idsOfKeys, type SettingValue } from './settings.ts';
import { isObject, parseJson } from './json.ts';
import { CARD_TABLE, fits, isServiceComponent, offerOf, refusalOf, RUNNING, type StartInstalls, VOICE_ENGINE, type WireComponentJob, type WireComponents } from '../../../../protocol/ui-bridge/components.mts';

const POLL_MS = 1000;
/** Between two tries of an index that could not be read. */
const OFFLINE_MS = 60_000;

/** What pages asked for and is not installed yet: config.json values to save after it, by component. */
export type InstallWishes = Record<string, Record<string, SettingValue>>;

export interface Installs {
  /** Once an agentd runs; `live` is false when that one has ended, whose downloads the next run begins again. */
  run(live: () => boolean): Promise<void>;
  install(id: string, values: Record<string, SettingValue>): void;
  /** These config keys were saved since: what waits for a download no longer sets them. */
  chosen(keys: string[]): void;
  /** False when its install had ended. */
  cancel(id: string): Promise<boolean>;
  /** False when the store has none. */
  remove(id: string): Promise<boolean>;
  /** agentd's `components_changed`. */
  ended(data: string): void;
  /** The window that showed the failures is gone. */
  told(): void;
}

export function startInstalls(o: {
  agentd: Pick<AgentdApi, 'json'>;
  /** The components agentd launches with; null outside a packaged app. */
  used(): readonly { id: string }[] | null;
  /** config.json's values by key. */
  saved(): Record<string, SettingValue>;
  save(values: Record<string, SettingValue>): void;
  wishes: { read(): InstallWishes; write(wishes: InstallWishes): void };
  wait(ms: number): Promise<void>;
  changed(installs: StartInstalls): void;
  /** These are in place, their settings saved. */
  installed(ids: string[]): void;
  /** The components on disk are read again, without agentd's restart: it has no part in the card table and starts a service when it is
   *  used. `keys`: the config keys saved for them, which agentd and the shell then take. */
  recompose(keys: string[]): void;
  /** `what`: the components and the pages' ids of the saved rows it is for. */
  restart(what: string[]): void;
  log(line: string): void;
}): Installs {
  const wishes = o.wishes.read();
  let needed: string[] = [], under: StartInstalls = {}, live = () => false;
  /** Installed, shown until agentd runs with it. */
  let placed: StartInstalls = {};
  /** Not begun again in this launch: why, null once canceled, removed or told. */
  const ended = new Map<string, StartInstalls[string] | null>();
  /** Those of `ended` whose index could not be read, asked for again once it can be. */
  const unread = new Set<string>();
  /** Installs this agentd took. */
  const begun = new Set<string>();
  /** A progress read can beat the feed's completion event, or the event can be lost in a gap. */
  const finishedByRead = new Set<string>();
  let turn: object | null = null, retry: object | null = null;

  const wanted = () => [...new Set([...needed, ...Object.keys(wishes)])].filter((id) => !ended.has(id));
  const tell = () => o.changed({ ...Object.fromEntries([...ended].filter((e): e is [string, StartInstalls[string]] => e[1] !== null)), ...under, ...placed });
  const copyOf = (body: WireComponents, id: string) => body.store.installed.find((c) => c.id === id && !c.broken && fits(id, c.version));
  const drop = (id: string) => {
    if (!(id in wishes)) return;
    delete wishes[id];
    o.wishes.write(wishes);
  };
  const end = (id: string, why: StartInstalls[string] | null) => {
    ended.set(id, why);
    unread.delete(id);
    begun.delete(id);
    drop(id);
  };
  const ask = async (method: string, path: string, json?: unknown) => {
    const { status, body } = await o.agentd.json(method, path, json);
    return { status, body: status === 200 || status === 202 ? body as unknown as WireComponents | null : null };
  };
  const place = (id: string, version: string) => { placed[id] = { id, version, state: 'installing', fraction: null, bytes: null, reason: null }; };

  /** Saves what waited for `ids` and has them used, by agentd's restart but for the card table and the services. Whether it restarts. */
  const finish = (ids: string[]): boolean => {
    const asked = ids.filter((id) => id in wishes), waited = { ...wishes };
    const values: Record<string, SettingValue> = Object.assign({}, ...asked.map((id) => wishes[id]));
    let ready = ids;
    try {
      if (Object.keys(values).length > 0) o.save(values);
      asked.forEach(drop);
    } catch (e) {
      o.log(`components installed, their settings not saved: ${String(e)}`);
      for (const id of asked) {
        end(id, { id, version: '', state: 'failed', fraction: null, bytes: null, reason: 'error:save' });
        delete placed[id];
        delete under[id];
      }
      ready = ids.filter((id) => !asked.includes(id));
    }
    o.installed(ready);
    const service = ready.filter(isServiceComponent);
    for (const id of service) delete under[id];
    const keys = service.flatMap((id) => Object.keys(waited[id] ?? {}));
    if (keys.length > 0) o.recompose(keys);
    ready = ready.filter((id) => !service.includes(id));
    if (ready.includes(CARD_TABLE)) {
      end(CARD_TABLE, null);
      delete placed[CARD_TABLE];
      o.recompose(Object.keys(waited[CARD_TABLE] ?? {}));
      ready = ready.filter((id) => id !== CARD_TABLE);
    }
    tell();
    if (ready.length === 0) return false;
    o.restart([...ready, ...idsOfKeys(ready.flatMap((id) => Object.keys(waited[id] ?? {})))]);
    return true;
  };

  const follow = async (alive: () => boolean) => {
    const mine = turn = {};
    const current = () => alive() && turn === mine;
    while (current()) {
      if (wanted().length === 0) {
        turn = null;
        under = {};
        return tell();
      }
      let body = (await ask('GET', '/components').catch(() => null))?.body;
      if (!current()) return;
      if (body?.index.url_set && wanted().some((id) => !begun.has(id) && !offerOf(body!, id))) {
        body = (await ask('POST', '/components/refresh').catch(() => null))?.body;
        if (!current()) return;
      }
      // A stored copy the app does not launch with is not whole or does not fit it: only another version is worth a download.
      for (const id of needed) {
        const copy = body && copyOf(body, id), offer = copy && offerOf(body!, id);
        if (!copy || ended.has(id) || id in wishes || begun.has(id) || (offer && offer.version !== copy.version)) continue;
        const why = offer ? null : refusalOf(body!, id);
        ended.set(id, why?.state === 'failed' ? why : null);
        if (!offer && body!.index.state === 'failed') unread.add(id);
      }
      if (body) {
        const now: StartInstalls = {}, stored: string[] = [], seen = wanted();
        for (const id of seen) {
          const job = body.jobs.find((j) => j.id === id), offer = offerOf(body, id);
          const at: WireComponentJob = { id, version: offer?.version ?? '', state: 'downloading', fraction: null, bytes: null, reason: null };
          if (begun.has(id)) {
            if (!job || job.state === 'failed') end(id, job ?? null);
            else if (job.state !== 'done') now[id] = job;
            else if (isServiceComponent(id)) finish([id]);
            else if (!placed[id]) {
              finishedByRead.add(id);
              place(id, job.version);
              delete under[id];
              finish([id]);
              if (!current()) return;
            }
            continue;
          }
          const copy = copyOf(body, id);
          if (job && RUNNING.has(job.state)) {
            begun.add(id);
            now[id] = job;
          } else if (copy && (!offer || offer.version === copy.version)) {
            if (isServiceComponent(id)) finish([id]);
            else {
              place(id, copy.version);
              stored.push(id);
            }
          } else if (!offer) {
            if (body.index.state === 'failed') {
              ended.set(id, body.index);
              unread.add(id);
            } else end(id, refusalOf(body, id));
          }
          else {
            const taken = await ask('POST', '/components/install', { id, version: offer.version }).catch(() => null);
            if (!current()) return;
            // Canceled while agentd was asked.
            if (!wanted().includes(id)) {
              void ask('POST', '/components/cancel', { id }).catch(() => {});
              continue;
            }
            // Not taken: an install canceled just before is still ending, and the next read asks again.
            if (taken?.status === 202) begun.add(id);
            now[id] = (taken?.status === 202 && taken.body?.jobs.find((j) => j.id === id)) || at;
          }
        }
        under = now;
        if (Object.keys(now).length === 0 && wanted().every((id) => seen.includes(id))) {
          turn = null;
          // Installed before this agentd started, which tells of no end.
          if (stored.length > 0 && finish(stored)) return;
          tell();
          const offline = () => [...unread].filter((id) => ended.has(id));
          if (offline().length === 0) return;
          retry = mine;
          await o.wait(OFFLINE_MS);
          if (!alive() || turn !== null || retry !== mine) return;
          for (const id of offline()) ended.delete(id);
          turn = mine;
          continue;
        }
        tell();
      }
      await o.wait(POLL_MS);
    }
  };

  return {
    async run(alive) {
      live = alive;
      turn = null;
      begun.clear();
      finishedByRead.clear();
      under = {};
      placed = {};
      const used = o.used(), saved = o.saved();
      for (const id of [...(used ?? []).map((c) => c.id), ...Object.keys(wishes), ...unread]) ended.delete(id);
      unread.clear();
      needed = used === null ? [] : [...(saved['plugins.voice'] === true && saved.voice_provider === 'gsv_cpp' ? [VOICE_ENGINE] : []),
        ...(saved['plugins.card_game'] === true ? [CARD_TABLE] : [])].filter((id) => !used.some((c) => c.id === id));
      if (wanted().length === 0) return tell();
      await follow(alive);
    },
    install(id, values) {
      ended.delete(id);
      begun.delete(id);
      finishedByRead.delete(id);
      delete placed[id];
      wishes[id] = values;
      o.wishes.write(wishes);
      under = { ...under, [id]: { id, version: '', state: 'downloading', fraction: null, bytes: null, reason: null } };
      tell();
      if (turn === null && live()) void follow(live);
    },
    chosen(keys) {
      const held = Object.entries(wishes).filter(([, values]) => keys.some((k) => k in values));
      if (held.length === 0) return;
      for (const [id, values] of held) {
        for (const k of keys) delete values[k];
        if (Object.keys(values).length === 0 && !begun.has(id)) end(id, null);
      }
      o.wishes.write(wishes);
      tell();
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
      // Before agentd tells of the end: nothing is saved for it.
      end(id, null);
      finishedByRead.delete(id);
      const removed = (await ask('POST', '/components/remove', { id })).status === 200;
      // The page reads the list again at this answer, which agentd's event can come after.
      if (removed && id === CARD_TABLE) o.recompose([]);
      return removed;
    },
    ended(data) {
      const e = parseJson(data);
      if (!isObject(e) || e.changed !== true) return;
      const id = String(e.id), at = under[id];
      // A service is started when used.
      if (isServiceComponent(id) || finishedByRead.delete(id)) return;
      if (at && 'version' in at) place(id, at.version);
      delete under[id];
      finish([id]);
    },
    told() {
      for (const id of ended.keys()) ended.set(id, null);
      tell();
    },
  };
}
