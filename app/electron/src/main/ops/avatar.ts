// `avatar.*` that map to one C3 message to the renderer, or read what it reported, the placement ops, and her look.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { ActionPlayed, ActionRow, Stats } from '../../common/c3.ts';
import { decodePlaylist, motionID, SPEEDS } from '../../common/character.ts';
import { isObject } from '../../common/json.ts';
import { modValues, SETTING_ROWS, settingRows } from '../../common/looks.ts';
import { chainRefused, chainRejected, playChainArg } from '../../common/motion-chain.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { EventSource } from '../../common/page.ts';
import { PlaylistPlayer } from '../../common/playlist.ts';
import { withSettings } from '../../common/settings.ts';
import { configStore } from '../config-store.ts';
import {
  ActionFailure, type ActionProgress, type ActionSpeed, type HostLink, type MotionEdits, type TransportOp,
} from '../renderer/link.ts';
import { isDance } from '../dances.ts';
import { playChain } from '../renderer/play-chain.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** What the ops need of the host link. */
export type AvatarHost = Pick<HostLink, 'hello' | 'hidden' | 'currentCharacter' | 'currentAppearance' | 'appearances'
  | 'layers' | 'hiddenLayers' | 'lastStats' | 'lastPipeline' | 'lastPlacement' | 'stopSpeech' | 'actions' | 'playAction' | 'stopAction' | 'playListed'
  | 'saveMotionEdits' | 'saveSwitches' | 'playChain' | 'on' | 'controlAction' | 'actionProgress' | 'livePlays' | 'linked'>;

/** From the hello's build and the last `pipeline` and `placement`. */
function avatarDetails(host: AvatarHost): OpAnswer<'avatar.details'> {
  const { hello, lastPipeline: p, lastPlacement: place } = host;
  return { renderer: hello?.build?.renderer ?? null, build: hello?.build?.git ?? null,
    pipeline: p && { character: p.character, appearance: p.appearance, fallbackRequested: p.appearance_fallback?.requested ?? null,
      ssaa: p.render.ssaa, shadowResolution: p.render.shadow_resolution, outline: p.render.outline, unsupported: p.render.unsupported,
      fpsRequested: p.fps.requested, fpsTarget: p.fps.target, suspended: p.suspended, gpuAllocatedMB: p.gpu.allocated_mb,
      framesSubmitted: p.frames.submitted, clip: p.clip, error: p.error },
    placement: place && { x: place.x, y: place.y, scale: place.scale } };
}

/** protocol.ts `AvatarStats`. */
const avatarStats = (s: Stats): Record<string, unknown> => ({ fps: s.fps,
  ...(s.frame_ms_p95 !== null && { frameMsP95: s.frame_ms_p95 }), ...(s.gpu_ms !== null && { gpuMs: s.gpu_ms }), gpuLoad: s.gpu_load });

const TRANSPORT_OPS: readonly unknown[] = ['pause', 'resume', 'seek'];

/** protocol.ts `ActionProgress`. */
const progressJson = (p: ActionProgress | null) => (p === null ? null : { id: p.id, tS: p.t, durationS: p.duration, paused: p.paused });
/** Metrics.avatarScale. */
const SCALES = { min: 0.5, max: 2 };
/** A renderer without `actions`. */
const UNLISTED = () => i18n.t('appMain:shared.motionsUnsupported');
/** What the user changed of her motions, which agentd keeps. */
export const MOTION_EDITS = '/behavior/motion_edits';
/** The motions she made or took from a video, which agentd keeps. */
export const LIBRARY = '/motions/library';

/** The motion of LIBRARY that made `action` of her table (motion_import/generated.py names it `generated_…`); undefined for any
 *  other action. */
export async function libraryMotion(ctx: OpsContext, action: string): Promise<{ id: string; travels: boolean } | undefined> {
  if (!action.startsWith('generated_')) return undefined;
  const { status, body } = await ctx.agentd.json('GET', LIBRARY);
  if (status !== 200) throw new BridgeFailure('failed', agentdError(status, body).code);
  return (body!.motions as { id: string; travels: boolean; action: string | null }[]).find((m) => m.action === action);
}

/** MOTION_EDITS' answer (protocol/C6-agentd-api/schemas/behavior-motion-edits.json). */
interface MotionEditsReply extends MotionEdits {
  switches: Record<string, boolean>;
  adjusted: { kind: string; key: string; reason: string }[];
  motion_overrides: OpAnswer<'avatar.motionOverrides.get'>;
  chain_links: OpAnswer<'avatar.motionChain.apply'>;
  clips: Record<string, string[]>;
  durations: Record<string, number>;
  titles: Record<string, string>;
}
const OFFLINE = () => new BridgeFailure('offline', 'agentd is unreachable');
/** Said when the character a page meant is no longer the current one. */
const CHANGED = () => i18n.t('appMain:shared.changed');

/** One per renderer link so every window's pages see and stop the one list: made on first use, when it starts taking the link's
 *  `action_played`. `character` is the avatar's when the list was started; `starts` counts the starts, stops and lost links, so a
 *  start that loaded her list meanwhile does not start. */
interface PlaylistHost { player: PlaylistPlayer; character: string | null; starts: number }
const playlistHosts = new WeakMap<AvatarHost, PlaylistHost>();

function playlistOf(ctx: OpsContext): PlaylistHost {
  const link = ctx.avatar;
  let h = playlistHosts.get(link);
  if (!h) {
    const made: PlaylistHost = h = { character: null, starts: 0, player: new PlaylistPlayer({
      send: (id, speed, loop) => (link.currentCharacter === null ? null : link.playListed(link.currentCharacter, id, speed, loop)),
      stop: (playId) => link.stopAction(playId),
    }) };
    link.on((e) => {
      // Nothing she played lives through a lost link.
      if (e.kind === 'lost') {
        made.starts += 1;
        made.player.characterChanged();
      }
      if (e.kind !== 'message' || e.message.type !== 'action_played') return;
      const m = e.message as ActionPlayed;
      const { player } = followCharacter(ctx, made);
      player.received(m.play_id, m.phase);
      const next = m.phase === 'started' ? player.next : null;
      if (next !== null && made.character !== null) ctx.dances?.ahead(made.character, next);
    });
    playlistHosts.set(link, made);
  }
  return followCharacter(ctx, h);
}

/** A character other than the one the list started on ends it. */
function followCharacter(ctx: OpsContext, h: PlaylistHost): PlaylistHost {
  const current = ctx.avatar.currentCharacter;
  if (h.character !== current) {
    h.player.characterChanged();
    h.character = current;
  }
  return h;
}

/** 舞蹈 turned off: stops the setlist and a dance (an `mmd_` action) the user played; other motions keep playing. */
export function stopDances(ctx: OpsContext): void {
  const link = ctx.avatar, h = playlistHosts.get(link);
  if (h) h.starts += 1;
  try {
    // The setlist's stop stops the play it sent; a dance the user played, shown or under a newer motion, is stopped apart.
    if (h?.player.state.kind === 'playing') h.player.stop();
    for (const p of link.livePlays) if (isDance(p.id)) link.stopAction(p.playId);
  } catch (e) {
    ctx.log(`dance off: stop_action not sent: ${errorText(e)}`);
  }
}

/** Empty when config.json cannot be read. */
const savedPlaylist = (ctx: OpsContext): OpAnswer<'character.getPlaylist'> => decodePlaylist(configStore.read(ctx.config.path)?.motion_playlist);

/** The desktop play panel's rule: move motions and ones lacking assets do not play alone. */
const playsAlone = (a: ActionRow): boolean => a.missing === null && a.section !== 'move';

export function avatarOps(ctx: OpsContext): PageOps {
  const { avatar: link, looks, placement } = ctx;
  const current = (): string => {
    const id = link.currentCharacter;
    if (id === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
    return id;
  };
  const bridged = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof ActionFailure) throw new BridgeFailure(e.code, e.message);
      throw e;
    }
  };
  /** Runs each call it gets after the one before it ended. */
  const inTurn = () => {
    let last: Promise<unknown> = Promise.resolve();
    return <T>(run: () => Promise<T>): Promise<T> => {
      const task = last.then(run);
      last = task.catch(() => {});
      return task;
    };
  };
  const switchTurn = inTurn(), weaponTurn = inTurn();
  const statsSource: EventSource = {
    subscribe: (onEvent) => {
      const tick = () => {
        const stats = link.lastStats;
        if (stats) onEvent({ event: 'stats', id: null, data: JSON.stringify(avatarStats(stats)) });
      };
      tick();
      const timer = setInterval(tick, 1000);
      return () => clearInterval(timer);
    },
  };
  // The play as it stands, then each of the link's changes.
  const progressSource: EventSource = {
    subscribe: (onEvent) => {
      const push = (p: ActionProgress | null) => onEvent({ event: 'actionProgress', id: null, data: JSON.stringify(progressJson(p)) });
      if (link.actionProgress) push(link.actionProgress);
      return link.on((e) => { if (e.kind === 'actionProgress') push(e.progress); });
    },
  };
  const characterId = (): string | null => link.currentCharacter ?? (ctx.library.launched || null);
  const characterOrFail = (): string => {
    const id = characterId();
    if (id === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
    return id;
  };
  /** The character a page names (1–64 bytes); `invalid_args` otherwise. */
  const characterArg = (v: unknown): string => {
    const id = motionID(v);
    if (id === null) throw new BridgeFailure('invalid_args', 'character id');
    return id;
  };
  /** `character_changed` unless `expected` is `id`. */
  const sameCharacter = (expected: string, id: string): string => {
    if (id !== expected) throw new BridgeFailure('character_changed', CHANGED());
    return id;
  };

  /** GET her motion edits, or PUT `change` of them and send the renderer what it plays by. */
  const motionEdits = async (character: string, change?: Record<string, unknown>): Promise<MotionEditsReply> => {
    const { status, body } = await (change ? ctx.agentd.json('PUT', MOTION_EDITS, { character_id: character, ...change })
      : ctx.agentd.json('GET', `${MOTION_EDITS}?character_id=${encodeURIComponent(character)}`)).catch(() => { throw OFFLINE(); });
    if (status !== 200) {
      const e = agentdError(status, body);
      if (e.code === 'not_stored') throw new BridgeFailure('failed', i18n.t('appMain:avatar.motionsNotStored'));
      throw new BridgeFailure(e.code, e.detail ?? '');
    }
    const reply = body as unknown as MotionEditsReply;
    if (change) link.saveMotionEdits(character, reply);
    return reply;
  };

  /** Has agentd take her along the way of `action`, once at 1×. False for one that does not walk, or without agentd: it plays on the spot. */
  const walked = async (action: string): Promise<boolean> => {
    const own = await libraryMotion(ctx, action).catch(() => undefined);
    if (!own?.travels) return false;
    const { status, body } = await ctx.agentd.json('POST', `${LIBRARY}/${encodeURIComponent(own.id)}/play`);
    if (status !== 200 || body?.accepted !== true) throw new BridgeFailure(String(body?.reason ?? agentdError(status, body).code), '');
    return true;
  };

  return {
    'avatar.details': () => avatarDetails(link),
    'avatar.setVisible': ([visible]) => {
      if (typeof visible !== 'boolean') throw new BridgeFailure('invalid_args', 'visible');
      ctx.setAvatarHidden(!visible);
      return null;
    },
    'avatar.setScale': async ([scale]) => {
      if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < SCALES.min || scale > SCALES.max) {
        throw new BridgeFailure('invalid_args', 'scale 0.5...2.0');
      }
      if (!await placement.setScale(scale)) throw new BridgeFailure('failed', i18n.t('appMain:avatar.notConnectedNow'));
      return null;
    },
    'avatar.keepClearOfMain': ([on]) => {
      if (typeof on !== 'boolean') throw new BridgeFailure('invalid_args', 'on');
      placement.keepClearOfMain(on);
      return null;
    },
    'avatar.stopSpeech': () => {
      if (!link.stopSpeech()) throw new BridgeFailure('failed', i18n.t('appMain:avatar.notConnectedNow'));
      return null;
    },
    'avatar.actions': () => bridged(async () => {
      const character = current(), table = await link.actions(character);
      const own = await motionEdits(character).catch(() => null);
      const switches = { ...table.switches, ...own?.switches, ...settingRows(configStore.read(ctx.config.path) ?? {}) };
      return table.actions.map((a) => {
        const row: OpAnswer<'avatar.actions'>[number] = { id: a.id, label: own?.titles[a.id] ?? a.name, enabled: switches[a.id] ?? a.default_enabled ?? true, section: a.section,
          trigger: a.trigger === '' ? null : a.trigger, durationS: own?.durations[a.id] ?? a.duration,
          missingReason: a.missing, playable: playsAlone(a) };
        if (a.missing !== null) row.missing = true;
        if (a.required_reason !== null) row.requiredReason = a.required_reason;
        if (a.media !== undefined) row.media = a.media;
        const clips = own?.clips[a.id];
        if (clips?.length) row.clips = clips;
        return row;
      });
    }),
    'avatar.playAction': ([id, speed, options]) => {
      const o = options ?? null;
      const loop = isObject(o) ? o.loop ?? false : false;
      if (typeof id !== 'string' || id === '' || typeof speed !== 'number' || !SPEEDS.includes(speed)
        || (o !== null && !isObject(o)) || typeof loop !== 'boolean') {
        throw new BridgeFailure('invalid_args', 'action id, speed 0.5, 1 or 2, and {loop?}');
      }
      return bridged(async () => {
        if (loop || speed !== 1 || !await walked(id)) await link.playAction(current(), id, speed as ActionSpeed, loop);
        return null;
      });
    },
    'avatar.stopAction': () => bridged(async () => {
      link.stopAction();
      return null;
    }),
    'avatar.controlAction': ([op, at]) => {
      if (!TRANSPORT_OPS.includes(op) || (op === 'seek' ? !(typeof at === 'number' && Number.isFinite(at) && at >= 0) : at !== undefined)) {
        throw new BridgeFailure('invalid_args', 'op pause, resume or seek, and at_s ≥ 0 with seek only');
      }
      return bridged(async () => {
        await link.controlAction(op as TransportOp, at as number | undefined);
        return null;
      });
    },
    'avatar.onActionProgress': watch('avatar.onActionProgress', progressSource),
    'avatar.setAppearance': ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'appearance id');
      return bridged(async () => {
        await looks.setAppearance(id);
        return null;
      });
    },
    'avatar.setWeapon': ([of, shown]) => {
      const expected = characterArg(of);
      if (typeof shown !== 'boolean') throw new BridgeFailure('invalid_args', 'shown: boolean');
      // The renderer takes one change at a time.
      return weaponTurn(() => bridged(async () => {
        sameCharacter(expected, current());
        await looks.setWeapon(shown);
        return null;
      }));
    },
    'avatar.setActionSwitches': ([of, raw]) => {
      const expected = characterArg(of);
      if (!isObject(raw) || !Object.values(raw).every((v) => typeof v === 'boolean')) {
        throw new BridgeFailure('invalid_args', 'switches');
      }
      const changes = raw as Record<string, boolean>;
      // Each save waits for the one before it, so she gets the table agentd answered last.
      return switchTurn(async () => {
        const character = sameCharacter(expected, current());
        const rows = Object.fromEntries(Object.entries(changes).filter(([id]) => Object.hasOwn(SETTING_ROWS, id)));
        if (Object.keys(rows).length > 0) {
          const values = Object.fromEntries(Object.entries(rows).map(([id, on]) => [SETTING_ROWS[id]!, on]));
          configStore.update(ctx.config.path, (doc) => withSettings(doc, values));
          ctx.settingsChanged(Object.keys(values));
          link.saveSwitches(character, rows).catch((e: unknown) => ctx.log(`switches of ${character} not sent: ${errorText(e)}`));
        }
        const motions = Object.fromEntries(Object.entries(changes).filter(([id]) => !Object.hasOwn(rows, id)));
        if (Object.keys(motions).length === 0) return { switches: rows, adjusted: [] };
        const { switches, adjusted } = await motionEdits(character, { switches: motions });
        return { switches: { ...switches, ...rows }, adjusted: adjusted.map(({ key, reason }) => ({ id: key, reason })) as OpAnswer<'avatar.setActionSwitches'>['adjusted'] };
      });
    },
    'avatar.modSettings.get': ([o]) => {
      const character = asObject(o)?.character;
      if (typeof character !== 'string' || character === '') throw new BridgeFailure('invalid_args', '{character}');
      return { appearances: looks.modSettings(character) };
    },
    'avatar.modSettings.set': ([o]) => {
      const r = asObject(o) ?? {};
      const appearance = motionID(r.appearance), values = modValues(r.values);
      if (typeof r.character !== 'string' || r.character === '' || appearance === null || values === null) {
        throw new BridgeFailure('invalid_args', '{character, appearance of 1–64 bytes, values: ≤64 switch ids → 0–255}');
      }
      return bridged(async () => {
        const receipt = await looks.saveModSettings(r.character as string, appearance, values);
        return { values: receipt.values, adjusted: receipt.adjusted };
      });
    },
    'avatar.motionOverrides.get': async ([of]) => (await motionEdits(sameCharacter(characterArg(of), characterOrFail()))).motion_overrides,
    'avatar.motionOverrides.set': async ([of, value]) => {
      const { adjusted } = await motionEdits(sameCharacter(characterArg(of), characterOrFail()), { motion_overrides: value });
      return { adjusted: adjusted as OpAnswer<'avatar.motionOverrides.set'>['adjusted'] };
    },
    'avatar.playChain': async ([of, value]) => {
      const expected = characterArg(of);
      const { start, speed } = playChainArg(value);
      const character = sameCharacter(expected, characterOrFail());
      // motion_import/generated.py names the clip of the action `generated_…` `imported_generated_…`.
      if (speed === 1 && start.startsWith('imported_') && await walked(start.slice('imported_'.length))) return null;
      await link.linked().catch(() => { throw new BridgeFailure('failed', i18n.t('appMain:avatar.linkLost')); });
      if (link.hello?.capabilities.includes('actions') !== true) throw new BridgeFailure('not_implemented', UNLISTED());
      // Answers once she reports the play started; an `ack` error ends it at once.
      const end = await playChain(link, character, start, speed as ActionSpeed, () => true);
      switch (end.kind) {
        case 'unsent': throw new BridgeFailure('not_implemented', UNLISTED());
        case 'timeout': throw new BridgeFailure('failed', i18n.t('appMain:shared.timeout'));
        case 'lost': throw new BridgeFailure('failed', i18n.t('appMain:shared.disconnected'));
        case 'refused': throw chainRefused(end.reason);
      }
      if (end.played.phase === 'rejected') throw chainRejected(end.played.reason ?? '');
      return null;
    },
    'avatar.motionChain.apply': async ([proposal]) => {
      const p = asObject(proposal) ?? {};
      const character = sameCharacter(characterArg(p.character), characterOrFail());
      return (await motionEdits(character, { chain: { package_key: p.package_key, links: p.links, edits: p.edits } })).chain_links;
    },
    'avatar.playPlaylist': async ([value]) => {
      const { start = null, resume = false } = asObject(value) ?? {};
      if ((start !== null && (typeof start !== 'number' || !Number.isInteger(start) || start < 0)) || typeof resume !== 'boolean') {
        throw new BridgeFailure('invalid_args', '{start?: item index, resume?: boolean}');
      }
      const h = playlistOf(ctx);
      const notStarted = { ok: false, reason: 'not_started' };
      if (h.character === null || link.hello === null) return notStarted;
      const character = h.character, ticket = ++h.starts;
      let songs: Set<string>;
      try {
        songs = new Set(((await ctx.dances!.list()).entries as { id: string; failed: Record<string, string> }[])
          .filter((e) => e.failed[character] === undefined).map((e) => e.id));
      } catch {
        return notStarted;
      }
      // A stop, 舞蹈 off, a lost link, a newer start or another character while the list loaded.
      if (h.starts !== ticket || followCharacter(ctx, h).character !== character) return notStarted;
      // Dances no longer in the library, and those that cannot be made for her, are skipped; `start` counts in the whole list.
      const saved = savedPlaylist(ctx);
      const items = saved.items.filter((id) => songs.has(id));
      const at = resume ? saved.items.indexOf(h.player.resume ?? '') : start ?? 0;
      const from = saved.items.slice(0, at).filter((id) => songs.has(id)).length;
      if (at < 0 || from >= items.length) return { ok: false, reason: 'empty' };
      if (resume) h.player.goOn({ ...saved, items }, from);
      else h.player.start({ ...saved, items }, start === null ? null : from);
      return h.player.state.kind === 'playing' ? { ok: true } : notStarted;
    },
    'avatar.stopPlaylist': () => {
      const h = playlistOf(ctx);
      h.starts += 1;
      h.player.stop();
      return { ok: true };
    },
    'avatar.playlistState': () => {
      const h = playlistOf(ctx), character = characterId(), { items } = savedPlaylist(ctx);
      const now = character === null ? null : h.player.position(items);
      const { resume } = h.player;
      return { playing: now !== null, index: now?.index ?? null, id: now?.id ?? null, resume: resume !== null && items.includes(resume) ? resume : null };
    },
    'avatar.onStats': watch('avatar.onStats', statsSource),
  };
}
