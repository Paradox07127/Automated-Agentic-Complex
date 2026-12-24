// `avatar.*` that map to one C3 message to the renderer, or read what it reported, the placement ops, and her look.
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { ActionPlayed, ActionRow, Stats } from '../../common/c3.ts';
import { decodePlaylist, motionID, SPEEDS } from '../../common/character.ts';
import { isObject } from '../../common/json.ts';
import { modValues, SETTING_ROWS, settingRows } from '../../common/looks.ts';
import { chainFailure, chainRefused, chainRejected, chainReply, playChainArg } from '../../common/motion-chain.ts';
import {
  loadOverrides, overridesArg, overridesEmpty, storeOverrides,
} from '../../common/motion-overrides.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { ChainSet } from '../../../../../web/src/bridge/protocol.ts';
import type { EventSource } from '../../common/page.ts';
import { PlaylistPlayer } from '../../common/playlist.ts';
import { withSettings } from '../../common/settings.ts';
import { configStore } from '../config-store.ts';
import {
  ActionFailure, type ActionProgress, type ActionSpeed, type HostLink, type LinkEvent, type TransportOp,
} from '../renderer/link.ts';
import { playChain } from '../renderer/play-chain.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { holdingMotions, listed } from './holding.ts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** What the ops need of the host link. */
export type AvatarHost = Pick<HostLink, 'hello' | 'hidden' | 'currentCharacter' | 'currentAppearance' | 'appearances'
  | 'layers' | 'hiddenLayers' | 'lastStats' | 'lastPipeline' | 'lastPlacement' | 'stopSpeech' | 'actions' | 'playAction' | 'stopAction' | 'playListed'
  | 'setMotionOverrides' | 'saveSwitches' | 'playChain' | 'on' | 'controlAction' | 'actionProgress' | 'livePlays' | 'linked'>;

/** From the hello's build and capabilities and the last `pipeline` and `placement`. */
function avatarDetails(host: AvatarHost): OpAnswer<'avatar.details'> {
  const { hello, lastPipeline: p, lastPlacement: place } = host;
  return { renderer: hello?.build?.renderer ?? null, build: hello?.build?.git ?? null,
    pipeline: p && { character: p.character, appearance: p.appearance, fallbackRequested: p.appearance_fallback?.requested ?? null,
      ssaa: p.render.ssaa, shadowResolution: p.render.shadow_resolution, outline: p.render.outline, unsupported: p.render.unsupported,
      fpsRequested: p.fps.requested, fpsTarget: p.fps.target, suspended: p.suspended, gpuAllocatedMB: p.gpu.allocated_mb,
      framesSubmitted: p.frames.submitted, clip: p.clip, error: p.error },
    placement: place && { x: place.x, y: place.y, scale: place.scale },
    livePose: hello && hello.capabilities.includes('live_pose') };
}

/** protocol.ts `AvatarStats`. */
const avatarStats = (s: Stats): Record<string, unknown> => ({ fps: s.fps,
  ...(s.frame_ms_p95 !== null && { frameMsP95: s.frame_ms_p95 }), ...(s.gpu_ms !== null && { gpuMs: s.gpu_ms }), gpuLoad: s.gpu_load });

const TRANSPORT_OPS: readonly unknown[] = ['pause', 'resume', 'seek'];

/** protocol.ts `ActionProgress`. */
const progressJson = (p: ActionProgress | null) => (p === null ? null : { id: p.id, tS: p.t, durationS: p.duration, paused: p.paused });
/** Metrics.avatarScale. */
const SCALES = { min: 0.5, max: 2 };
const NO_LINK = () => i18n.t('appMain:shared.noLink');
/** A renderer without `actions`. */
const UNLISTED = () => i18n.t('appMain:shared.motionsUnsupported');
/** agentd's switches of her motions. */
export const SWITCHES = '/behavior/action_switches';
const OFFLINE = () => new BridgeFailure('offline', 'agentd is unreachable');
/** Said when the character a page meant is no longer the current one. */
const CHANGED = () => i18n.t('appMain:shared.changed');

/** A list without an error sends that character's stored set when it is not empty.
 *  Not retried. */
export function resendOverrides(link: Pick<AvatarHost, 'setMotionOverrides'>, configPath: string, e: LinkEvent,
  log: (line: string) => void): void {
  if (e.kind !== 'message' || e.message.type !== 'actions' || e.message.error !== undefined) return;
  const character = e.message.character as string;
  const stored = loadOverrides(configStore.read(configPath) ?? {}, character);
  if (stored === null || overridesEmpty(stored)) return;
  link.setMotionOverrides(character, stored).then(
    (r) => log(`motion_overrides ${character} applied pools=${r.applied.pools} blend_in=${r.applied.blend_in} adjusted=${r.adjusted.length}`),
    (err: unknown) => log(`motion_overrides ${character} failed: ${errorText(err)}`));
}

/** One per renderer link so every window's pages see and stop the one list: made on first use, when it starts taking the link's
 *  `action_played`. `character` is the avatar's when the list was started; `starts` counts the starts, stops and lost links, so a
 *  start that loaded her list meanwhile does not start. */
interface PlaylistHost { player: PlaylistPlayer; character: string | null; starts: number }
const playlistHosts = new WeakMap<AvatarHost, PlaylistHost>();

/** Null without a link. */
function playlistOf(ctx: OpsContext): PlaylistHost | null {
  const link = ctx.avatar;
  if (!link) return null;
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
      followCharacter(ctx, made).player.received(m.play_id, m.phase);
    });
    playlistHosts.set(link, made);
  }
  return followCharacter(ctx, h);
}

/** A character other than the one the list started on ends it. */
function followCharacter(ctx: OpsContext, h: PlaylistHost): PlaylistHost {
  const current = ctx.avatar?.currentCharacter ?? null;
  if (h.character !== current) {
    h.player.characterChanged();
    h.character = current;
  }
  return h;
}

/** 舞蹈 turned off: stops the setlist and a dance (an `mmd_` action) the user played; other motions keep playing. */
export function stopDances(ctx: OpsContext): void {
  const link = ctx.avatar;
  const h = link && playlistHosts.get(link);
  if (h) h.starts += 1;
  try {
    // The setlist's stop stops the play it sent; a dance the user played, shown or under a newer motion, is stopped apart.
    if (h?.player.state.kind === 'playing') h.player.stop();
    for (const p of link?.livePlays ?? []) if (p.id.startsWith('mmd_')) link!.stopAction(p.playId);
  } catch (e) {
    ctx.log(`dance off: stop_action not sent: ${errorText(e)}`);
  }
}

/** Empty when config.json cannot be read. */
const savedPlaylist = (ctx: OpsContext): OpAnswer<'character.getPlaylist'> => decodePlaylist(configStore.read(ctx.config.path)?.motion_playlist);

/** The desktop play panel's rule: move motions and ones lacking assets do not play alone. */
const playsAlone = (a: ActionRow): boolean => a.missing === null && a.section !== 'move';

export function avatarOps(ctx: OpsContext): PageOps {
  const host = (): AvatarHost => {
    if (!ctx.avatar) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnectedConfig'));
    return ctx.avatar;
  };
  const current = (): string => {
    const id = host().currentCharacter;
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
  const looks = (op: string) => {
    if (!ctx.looks) throw new BridgeFailure('not_implemented', op);
    return ctx.looks;
  };
  const placement = () => {
    if (!ctx.placement) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnectedConfig'));
    return ctx.placement;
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
  const switchTurn = inTurn(), layerTurn = inTurn();
  const fallback = () => ctx.library?.launched || null;
  const statsSource: EventSource = {
    subscribe: (onEvent) => {
      const tick = () => {
        const stats = ctx.avatar?.lastStats;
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
      const link = ctx.avatar;
      if (!link) return () => {};
      const push = (p: ActionProgress | null) => onEvent({ event: 'actionProgress', id: null, data: JSON.stringify(progressJson(p)) });
      if (link.actionProgress) push(link.actionProgress);
      return link.on((e) => { if (e.kind === 'actionProgress') push(e.progress); });
    },
  };
  const characterId = (): string | null => ctx.avatar?.currentCharacter ?? fallback();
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

  /** The chain edits her renderer read as it loaded her; null while none was made since. */
  let chainsAtStart: ChainSet[] | null = null;

  return {
    'avatar.details': () => avatarDetails(host()),
    'avatar.setVisible': ([visible]) => {
      if (typeof visible !== 'boolean') throw new BridgeFailure('invalid_args', 'visible');
      host();
      ctx.setAvatarHidden(!visible);
      return null;
    },
    'avatar.setScale': async ([scale]) => {
      if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < SCALES.min || scale > SCALES.max) {
        throw new BridgeFailure('invalid_args', 'scale 0.5...2.0');
      }
      if (!await placement().setScale(scale)) throw new BridgeFailure('failed', i18n.t('appMain:avatar.notConnectedNow'));
      return null;
    },
    'avatar.keepClearOfMain': ([on]) => {
      if (typeof on !== 'boolean') throw new BridgeFailure('invalid_args', 'on');
      placement().keepClearOfMain(on);
      return null;
    },
    'avatar.stopSpeech': () => {
      if (!host().stopSpeech()) throw new BridgeFailure('failed', i18n.t('appMain:avatar.notConnectedNow'));
      return null;
    },
    'avatar.actions': () => bridged(async () => {
      const character = current(), table = await host().actions(character);
      const kept = await ctx.agentd?.json('GET', `${SWITCHES}?character_id=${encodeURIComponent(character)}`).catch(() => null);
      const own = kept?.status === 200 ? kept.body as unknown as { switches: Record<string, boolean>; clips: Record<string, string[]>; titles: Record<string, string> } : null;
      const switches = { ...table.switches, ...own?.switches, ...settingRows(configStore.read(ctx.config.path) ?? {}) };
      return table.actions.map((a) => {
        const row: OpAnswer<'avatar.actions'>[number] = { id: a.id, label: own?.titles[a.id] ?? a.name, enabled: switches[a.id] ?? a.default_enabled ?? true, section: a.section,
          trigger: a.trigger === '' ? null : a.trigger, durationS: a.duration,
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
        await host().playAction(current(), id, speed as ActionSpeed, loop);
        return null;
      });
    },
    'avatar.stopAction': () => bridged(async () => {
      host().stopAction();
      return null;
    }),
    'avatar.controlAction': ([op, at]) => {
      if (!TRANSPORT_OPS.includes(op) || (op === 'seek' ? !(typeof at === 'number' && Number.isFinite(at) && at >= 0) : at !== undefined)) {
        throw new BridgeFailure('invalid_args', 'op pause, resume or seek, and at_s ≥ 0 with seek only');
      }
      const link = host();
      return bridged(async () => {
        await link.controlAction(op as TransportOp, at as number | undefined);
        return null;
      });
    },
    'avatar.onActionProgress': watch('avatar.onActionProgress', progressSource),
    'avatar.setAppearance': ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'appearance id');
      return bridged(async () => {
        await looks('avatar.setAppearance').setAppearance(id);
        return null;
      });
    },
    'avatar.setLayers': ([of, change]) => {
      const expected = characterArg(of);
      const c = asObject(change) ?? {};
      const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '');
      if (!ids(c.hide) || !ids(c.show)) throw new BridgeFailure('invalid_args', '{hide, show: layer ids}');
      const hide = c.hide, show = c.show;
      // The renderer takes one change at a time.
      return layerTurn(() => bridged(async () => {
        sameCharacter(expected, current());
        await looks('avatar.setLayers').setLayers({ hide, show });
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
        const link = host(), character = sameCharacter(expected, current());
        const mirror = (table: Record<string, boolean>) => {
          link.saveSwitches(character, table).catch((e: unknown) => ctx.log(`switches of ${character} not sent: ${errorText(e)}`));
        };
        const rows = Object.fromEntries(Object.entries(changes).filter(([id]) => Object.hasOwn(SETTING_ROWS, id)));
        if (Object.keys(rows).length > 0) {
          const values = Object.fromEntries(Object.entries(rows).map(([id, on]) => [SETTING_ROWS[id]!, on]));
          configStore.update(ctx.config.path, (doc) => withSettings(doc, values));
          ctx.settingsChanged?.(Object.keys(values));
          mirror(rows);
        }
        const motions = Object.fromEntries(Object.entries(changes).filter(([id]) => !Object.hasOwn(rows, id)));
        if (Object.keys(motions).length === 0) return { switches: rows, adjusted: [] };
        if (!ctx.agentd) throw OFFLINE();
        const { status, body } = await ctx.agentd.json('PUT', SWITCHES, { character_id: character, switches: motions }).catch(() => { throw OFFLINE(); });
        if (status !== 200) {
          const e = agentdError(status, body);
          throw new BridgeFailure(e.code, e.detail ?? '');
        }
        const { switches, adjusted } = body as unknown as OpAnswer<'avatar.setActionSwitches'>;
        mirror(switches);
        return { switches: { ...switches, ...rows }, adjusted };
      });
    },
    'avatar.modSettings.get': ([o]) => {
      const store = looks('avatar.modSettings.get');
      const character = asObject(o)?.character;
      if (typeof character !== 'string' || character === '') throw new BridgeFailure('invalid_args', '{character}');
      return { appearances: store.modSettings(character) };
    },
    'avatar.modSettings.set': ([o]) => {
      const store = looks('avatar.modSettings.set');
      const r = asObject(o) ?? {};
      const appearance = motionID(r.appearance), values = modValues(r.values);
      if (typeof r.character !== 'string' || r.character === '' || appearance === null || values === null) {
        throw new BridgeFailure('invalid_args', '{character, appearance of 1–64 bytes, values: ≤64 switch ids → 0–255}');
      }
      return bridged(async () => {
        const receipt = await store.saveModSettings(r.character as string, appearance, values);
        return { values: receipt.values, adjusted: receipt.adjusted };
      });
    },
    'avatar.motionOverrides.get': ([of]) => {
      const id = sameCharacter(characterArg(of), characterOrFail());
      return loadOverrides(configStore.read(ctx.config.path) ?? {}, id) ?? { pools: {}, blend_in: {} };
    },
    'avatar.motionOverrides.set': ([of, value]) => {
      const expected = characterArg(of);
      const overrides = overridesArg(value);
      if (overrides === null) {
        throw new BridgeFailure('invalid_args', '{pools ≤64 of 1–64 {clip, weight 1–100000}, blend_in ≤512 of 0–2}');
      }
      const link = host();
      const character = sameCharacter(expected, characterOrFail());
      // Stored first; the store stays when sending fails.
      try {
        configStore.update(ctx.config.path, (doc) => storeOverrides(doc, character, overrides));
      } catch (e) {
        ctx.log(`motion_overrides ${character} not stored: ${errorText(e)}`);
        throw new BridgeFailure('not_stored', i18n.t('appMain:avatar.overridesNotStored', { error: errorText(e) }));
      }
      if (!listed(link).includes('actions')) throw new BridgeFailure('stored_not_applied', UNLISTED());
      return link.setMotionOverrides(character, overrides).then(
        // C3's schema pairs each `kind` with its reasons; the generated type does not.
        ({ applied: { pools, blend_in }, adjusted }) => ({ applied: { pools, blend_in }, adjusted: adjusted as OpAnswer<'avatar.motionOverrides.set'>['adjusted'] }),
        (e: unknown) => {
          if (e instanceof ActionFailure) throw new BridgeFailure('stored_not_applied', e.message);
          throw e;
        });
    },
    'avatar.playChain': async ([of, value]) => {
      const expected = characterArg(of);
      const { start, speed } = playChainArg(value);
      const link = host();
      const character = sameCharacter(expected, characterOrFail());
      await link.linked().catch(() => { throw new BridgeFailure('failed', i18n.t('appMain:avatar.linkLost')); });
      if (!listed(link).includes('actions')) throw new BridgeFailure('not_implemented', UNLISTED());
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
      // The tool refuses a proposal that breaks its shape or names a clip she lacks.
      if (!isObject(proposal)) throw new BridgeFailure('invalid_args', '{schema, character, package_key, edits}');
      const { library, avatar: link, switcher: sw } = ctx;
      if (!library?.catalog || !link || !sw) throw new BridgeFailure('failed', NO_LINK());
      // agentd draws from the new pack by itself and names every clip it asks for, so the renderer goes on.
      return holdingMotions(link, sw, async (character) => {
        const file = join(tmpdir(), `agentic-complex-motion-chain-${randomUUID()}.json`);
        writeFileSync(file, JSON.stringify(proposal));
        try {
          const { last, status, stderr } = await library.runTool('motion_tool.py',
            ['chain', '--library', dirname(library.catalog!), '--character', character, '--proposal', file]);
          if (status !== 0) throw chainFailure(stderr);
          const reply = chainReply(last) as unknown as OpAnswer<'avatar.motionChain.apply'>;
          if (chainsAtStart === null) {
            chainsAtStart = reply.before;
            const off = link.on((e) => {
              if (e.kind !== 'character' || e.event.kind === 'failed') return;
              chainsAtStart = null;
              off();
            });
          }
          return reply;
        } finally {
          rmSync(file, { force: true });
        }
      });
    },
    'avatar.motionChain.atStart': () => chainsAtStart,
    'avatar.playPlaylist': async ([value]) => {
      const start = asObject(value)?.start ?? 0;
      if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) {
        throw new BridgeFailure('invalid_args', '{start?: item index}');
      }
      const h = playlistOf(ctx), link = ctx.avatar;
      const notStarted = { ok: false, reason: 'not_started' };
      if (h === null || !link || characterId() === null || h.character === null || link.hello === null) return notStarted;
      const character = h.character, ticket = ++h.starts;
      let rows: ActionRow[];
      try {
        rows = (await link.actions(character)).actions;
      } catch {
        return notStarted;
      }
      // A stop, 舞蹈 off, a lost link, a newer start or another character while her list loaded.
      if (h.starts !== ticket || followCharacter(ctx, h).character !== character) return notStarted;
      // Items she cannot play are skipped; `start` counts in the whole list.
      const hers = new Set(rows.filter(playsAlone).map((a) => a.id));
      const saved = savedPlaylist(ctx);
      const items = saved.items.filter((id) => hers.has(id));
      const from = saved.items.slice(0, start).filter((id) => hers.has(id)).length;
      if (from >= items.length) return { ok: false, reason: 'empty' };
      h.player.start({ ...saved, items }, from);
      return h.player.state.kind === 'playing' ? { ok: true } : notStarted;
    },
    'avatar.stopPlaylist': () => {
      const h = playlistOf(ctx);
      if (h) h.starts += 1;
      h?.player.stop();
      return { ok: true };
    },
    'avatar.playlistState': () => {
      const h = playlistOf(ctx), character = characterId();
      const now = h === null || character === null ? null : h.player.position(savedPlaylist(ctx).items);
      return { playing: now !== null, index: now?.index ?? null, id: now?.id ?? null };
    },
    'avatar.onStats': watch('avatar.onStats', statsSource),
  };
}
