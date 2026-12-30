// agentd's answers about the installed characters (`GET /characters`, `GET /characters/<id>/preview`), for every part of the
// shell that shows one; the last list stands while agentd restarts.
import { open } from 'node:fs/promises';
import type { AgentdApi } from '../common/c6.ts';
import type { ChildState } from '../common/agentd.ts';
import { BridgeFailure } from '../common/bridge.ts';
import type { ArtKind, PictureName } from '../common/character.ts';
import type { AppearanceOption } from '../common/looks.ts';
import type { AgentdResponses, CharactersResponse } from '../../../../web/src/bridge/agentd-routes.generated.ts';

export type Listed = CharactersResponse['characters'][number];
/** One whose package agentd can read. */
export type Character = Exclude<Listed, { unreadable: unknown }>;
export type CharacterPreview = AgentdResponses['GET /characters/:character_id/preview'];

/** The looks of the character's own package. */
export const ownLooks = (c: Listed | undefined): AppearanceOption[] =>
  (c !== undefined && 'appearances' in c ? c.appearances.map((a) => ({ ...a, name: a.name ?? a.id })) : []);

const OFFLINE = () => new BridgeFailure('offline', 'agentd is unreachable');

/** The bytes at `place`; null once another file is under its name. */
async function readAt({ file, offset, size, mark }: NonNullable<Character['art'][ArtKind]>): Promise<Buffer | null> {
  const handle = await open(file).catch(() => null);
  if (handle === null) return null;
  try {
    const st = await handle.stat({ bigint: true });
    if (`${st.size}-${st.mtimeNs}` !== mark) return null;
    return (await handle.read(Buffer.alloc(size), 0, size, offset)).buffer;
  } finally {
    await handle.close();
  }
}

export class Roster {
  private readonly agentd: Pick<AgentdApi, 'json'>;
  private readonly changed: () => void;
  private last: CharactersResponse | null = null;
  /** The number of the last request, and of the one `last` answers. */
  private sent = 0;
  private answered = 0;
  /** Resolves once agentd answers or its start failed; null when neither is awaited. */
  private coming: PromiseWithResolvers<void> | null = Promise.withResolvers();
  /** Counts the states of agentd's process. */
  private states = 0;

  /** `changed`: agentd answered other than before. */
  constructor(agentd: Pick<AgentdApi, 'json'>, changed: () => void = () => {}) {
    this.agentd = agentd;
    this.changed = changed;
  }

  /** The state of agentd's process; `stopped` also once it was asked to restart, before it ends. */
  async agentdIs(kind: ChildState['kind']): Promise<void> {
    const state = ++this.states;
    if (kind === 'starting' || kind === 'stopped') {
      this.coming ??= Promise.withResolvers();
      return;
    }
    if (kind === 'running') await this.ask();
    if (state !== this.states) return;
    this.coming?.resolve();
    this.coming = null;
  }

  /** Null when agentd does not answer. */
  async ask(): Promise<CharactersResponse | null> {
    const request = ++this.sent, reply = await this.agentd.json('GET', '/characters').catch(() => null);
    if (reply?.status !== 200) return null;
    if (request < this.answered) return this.last;
    this.answered = request;
    const before = JSON.stringify(this.last), now = this.last = reply.body as unknown as CharactersResponse;
    if (JSON.stringify(now) !== before) this.changed();
    return now;
  }

  /** What agentd says now, else said last, then without `character`, the one it speaks as. The first reader waits while agentd starts. */
  async read(): Promise<Pick<CharactersResponse, 'characters'> & Partial<CharactersResponse>> {
    const before = this.last, now = await this.ask();
    if (now !== null) return now;
    if (before !== null) return { characters: before.characters };
    await this.coming?.promise;
    if (this.last === null) throw OFFLINE();
    return this.last;
  }

  /** `id` in the last answer. */
  of(id: string): Listed | undefined {
    return this.last?.characters.find((c) => c.id === id);
  }

  /** Why agentd cannot use the package of `id`, a protocol/errors code; null when it can, and for one it does not know. */
  async unreadable(id: string): Promise<string | null> {
    await this.ask();
    const c = this.of(id);
    return c !== undefined && 'unreadable' in c ? c.unreadable.code : null;
  }

  /** The picture behind `characters/<id>/<name>.<its type>`; null without one. */
  async art(id: string, name: PictureName): Promise<Buffer | null> {
    const read = async () => {
      const c = this.of(id);
      if (c === undefined || 'unreadable' in c) return null;
      const place = name.startsWith('stickers/') ? c.stickers?.[name.slice('stickers/'.length)] : c.art[name as ArtKind];
      return place === undefined ? null : readAt(place);
    };
    return await read() ?? (await this.ask() === null ? null : read());
  }

  /** Null for a character agentd does not know; throws why her package has nothing to preview. Waits while agentd starts. */
  async preview(id: string): Promise<CharacterPreview | null> {
    const ask = () => this.agentd.json('GET', `/characters/${id}/preview`).catch(() => null);
    let reply = await ask();
    if (reply === null && this.coming !== null) {
      await this.coming.promise;
      reply = await ask();
    }
    if (reply === null) throw OFFLINE();
    if (reply.status === 404) return null;
    if (reply.status !== 200) throw new BridgeFailure(String(reply.body?.error ?? `http_${reply.status}`), String(reply.body?.detail ?? ''));
    return reply.body as unknown as CharacterPreview;
  }
}
