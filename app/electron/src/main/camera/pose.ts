// Her poses: the slots of her list's pose rows, one `set_pose` per `set`, and the user's lock per character in config.json
// `pose_lock`, sent again when her list arrives.
import { BridgeFailure } from '../../common/bridge.ts';
import { i18n } from '../../common/i18n.ts';
import type { ActionRow } from '../../common/c3.ts';
import { isObject } from '../../common/json.ts';
import { WEAPON } from '../../common/placement.ts';
import { afterSeconds } from '../../common/sleep.ts';
import type { CommandResult, HostLink, PoseState } from '../renderer/link.ts';
import { configStore } from '../config-store.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** `actions[].pose`, in menu order. */
const POSE_SLOTS = ['stand', 'akimbo', 'sit', 'floor', 'lie', WEAPON] as const;

interface PoseSlot {
  slot: (typeof POSE_SLOTS)[number];
  /** The pose row's action id; null when the character has no row for this slot. */
  id: string | null;
  /** Why the slot cannot be chosen; null when it can. */
  reason: string | null;
}

/** Seconds to wait for the `ack`. */
const REPLY_TIMEOUT = 2;
const failureText = (reason: string): string => {
  switch (reason) {
    case 'unsupported': return i18n.t('appMain:pose.unsupported');
    case 'timeout': return i18n.t('appMain:shared.timeout');
    case 'invalid': return i18n.t('appMain:pose.invalid');
    case 'busy': return i18n.t('appMain:shared.busy');
    case 'disconnected': return i18n.t('appMain:shared.disconnected');
    default: return i18n.t('appMain:pose.failed');
  }
};

interface PoseOptions { link: Pick<HostLink, 'on' | 'sendSetPose' | 'hiddenLayers'>; configPath: string; log(line: string): void }

export class AvatarPoses {
  private readonly o: PoseOptions;
  /** The character of the last list; `set` sends for it and writes its lock. */
  private character: string | null = null;
  slots: PoseSlot[] = [];
  /** From the last `pose_state`: the held row's id, null when she is automatic. */
  current: string | null = null;
  locked = false;

  constructor(o: PoseOptions) {
    this.o = o;
    o.link.on((e) => {
      if (e.kind === 'layers' && this.current !== null && this.current === this.weapon()?.id && this.weaponHidden) {
        void this.set(null, false).catch((x: unknown) => o.log(`pose: her weapon is not put away: ${errorText(x)}`));
      }
      if (e.kind !== 'message' || e.message.type !== 'actions' || e.message.error !== undefined) return;
      const { character, actions } = e.message;
      if (typeof character === 'string' && Array.isArray(actions)) this.listed(character, actions as ActionRow[]);
    });
  }

  /** The slot that draws her weapon; undefined when she has none. */
  weapon(): PoseSlot | undefined { return this.slots.find((s) => s.slot === WEAPON && s.id !== null); }

  get weaponHidden(): boolean { return this.o.link.hiddenLayers.includes(WEAPON); }

  private listed(character: string, actions: ActionRow[]): void {
    if (character !== this.character) {
      this.current = null;
      this.locked = false;
    }
    this.character = character;
    this.slots = POSE_SLOTS.map((slot) => {
      const row = actions.find((a) => a.pose === slot);
      return row ? { slot, id: row.id, reason: row.missing } : { slot, id: null, reason: i18n.t('appMain:pose.noRow') };
    });
    let locks: unknown;
    try {
      locks = configStore.readStrict(this.o.configPath).pose_lock;
    } catch (e) {
      return this.o.log(`pose_lock: config.json unreadable: ${errorText(e)}`);
    }
    const id = isObject(locks) ? locks[character] : undefined;
    if (typeof id === 'string' && this.slots.some((s) => s.id === id && s.reason === null && !(s.slot === WEAPON && this.weaponHidden))) this.o.link.sendSetPose(id, true);
  }

  /** Resolves once the avatar acks `ok`, then stores `id` as the character's lock when `lock` is true and clears it otherwise. */
  async set(id: string | null, lock: boolean): Promise<void> {
    const character = this.character;
    const reply = await new Promise<CommandResult>((resolve) => {
      const cancel = afterSeconds(REPLY_TIMEOUT, () => resolve({ ok: false, reason: 'timeout' }));
      const answer = (r: CommandResult) => { cancel(); resolve(r); };
      if (character === null || !this.o.link.sendSetPose(id, lock, answer)) answer({ ok: false, reason: 'unsupported' });
    });
    if (!reply.ok) throw new Error(failureText(reply.reason));
    try {
      configStore.update(this.o.configPath, (config) => {
        const { [character!]: _old, ...others } = isObject(config.pose_lock) ? config.pose_lock : {};
        return { ...config, pose_lock: lock && id !== null ? { ...others, [character!]: id } : others };
      });
    } catch (e) {
      this.o.log(`pose_lock: config.json not written: ${errorText(e)}`);
      throw new BridgeFailure('failed', i18n.t('appMain:pose.notSaved'));
    }
  }

  /** Drops a state of a character other than the last list's. */
  state(s: PoseState): void {
    if (s.character !== this.character) return;
    this.current = s.id;
    this.locked = s.locked;
  }
}

/** `desktop.onState` `poses` for the desktop wheel; null when no slot has a row, as the avatar then did not list `poses`. */
export function desktopPoses(poses: AvatarPoses): { slots: { title: string; id: string | null; reason: string | null }[]; current: string | null } | null {
  if (!poses.slots.some((s) => s.id !== null)) return null;
  const armed = poses.weaponHidden ? undefined : poses.weapon();
  return {
    slots: poses.slots.filter((s) => s.slot !== WEAPON || s === armed).map((s) => (s === armed && s.id === poses.current
      // Automatic again, she puts it away.
      ? { title: i18n.t('appMain:pose.stow'), id: null, reason: null }
      : { title: i18n.t(`appMain:pose.titles.${s.slot}`), id: s.id, reason: s.reason })),
    current: poses.current,
  };
}
