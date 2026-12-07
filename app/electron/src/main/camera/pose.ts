// The character card reads pose slots from `actions[].pose`, one `set_pose` per
// `set`, and the user's lock per character in config.json `pose_lock`, sent again when the character's list arrives; the
// menu's pose items.
import { i18n } from '../../common/i18n.ts';
import type { ActionRow } from '../../common/c3.ts';
import { isObject } from '../../common/json.ts';
import type { CommandResult, LinkEvent, PoseState } from '../renderer/link.ts';
import { readObject, writeObject } from '../ops/settings.ts';

export interface PoseSlot {
  slot: string;
  /** The pose row's action id; null when the character has no row for this slot. */
  id: string | null;
  available: boolean;
  /** Why the slot cannot be chosen; null when it can. */
  reason: string | null;
}

export interface PosePorts {
  /** Sends `set_pose` for the avatar's character; `answer` runs once with its `ack`. False when not sent. */
  setPose(id: string | null, lock: boolean, answer: (r: CommandResult) => void): boolean;
  /** `pose_lock[character]`; null when there is none. */
  lock(character: string): string | null;
  /** Writes `pose_lock[character]`; null removes it. */
  setLock(character: string, id: string | null): void;
  /** Runs `fire` after `seconds`; returns its cancel. */
  schedule?(seconds: number, fire: () => void): () => void;
}

/** `actions[].pose`, in menu order. */
export const POSE_SLOTS = ['stand', 'akimbo', 'sit', 'floor', 'lie'] as const;
const poseTitle = (slot: string): string =>
  ((POSE_SLOTS as readonly string[]).includes(slot) ? i18n.t(`appMain:pose.titles.${slot as (typeof POSE_SLOTS)[number]}`) : slot);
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

/** AvatarPoses.Failure: `reason` is `unsupported`, `timeout` or the `ack.error`. */
export class PoseFailure extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(failureText(reason));
    this.reason = reason;
  }
}

const timer = (seconds: number, fire: () => void) => {
  const t = setTimeout(fire, seconds * 1000);
  return () => clearTimeout(t);
};

export class AvatarPoses {
  private readonly ports: PosePorts;
  /** The character of the last list; `set` sends for it and writes its lock. */
  character: string | null = null;
  slots: PoseSlot[] = [];
  /** From the last `pose_state`: the held row's id, null when she is automatic. */
  current: string | null = null;
  locked = false;

  constructor(ports: PosePorts) {
    this.ports = ports;
  }

  /** One slot per name from the list's pose rows; a stored lock on an available row is sent again. */
  listed(character: string, actions: ActionRow[]): PoseSlot[] {
    if (character !== this.character) {
      this.current = null;
      this.locked = false;
    }
    this.character = character;
    this.slots = POSE_SLOTS.map((slot) => {
      const row = actions.find((a) => a.pose === slot);
      return row ? { slot, id: row.id, available: row.missing === null, reason: row.missing } : { slot, id: null, available: false, reason: i18n.t('appMain:pose.noRow') };
    });
    const id = this.ports.lock(character);
    if (id !== null && this.slots.some((s) => s.id === id && s.available)) this.ports.setPose(id, true, () => {});
    return this.slots;
  }

  /** Resolves once the avatar acks `ok`, then stores `id` as the character's lock when `lock` is true and clears it otherwise. */
  async set(id: string | null, lock: boolean): Promise<void> {
    const character = this.character;
    if (character === null) throw new PoseFailure('unsupported');
    await new Promise<void>((resolve, reject) => {
      let open = true, cancel = () => {};
      const answer = (r: CommandResult) => {
        if (!open) return;
        open = false;
        cancel();
        if (r.ok) resolve();
        else reject(new PoseFailure(r.reason));
      };
      if (!this.ports.setPose(id, lock, answer)) return answer({ ok: false, reason: 'unsupported' });
      if (open) cancel = (this.ports.schedule ?? timer)(REPLY_TIMEOUT, () => answer({ ok: false, reason: 'timeout' }));
    });
    this.ports.setLock(character, lock ? id : null);
  }

  /** Drops a state of a character other than the last list's. */
  state(s: PoseState): void {
    if (s.character !== this.character) return;
    this.current = s.id;
    this.locked = s.locked;
  }
}

/** The menu's pose items; null when no slot has a row, as the avatar then did not list `poses`. */
export function poseMenu(poses: AvatarPoses): { options: (PoseSlot & { title: string })[]; current: string | null; locked: boolean } | null {
  if (!poses.slots.some((s) => s.id !== null)) return null;
  return { options: poses.slots.map((s) => ({ ...s, title: poseTitle(s.slot) })), current: poses.current, locked: poses.locked };
}

/** `desktop.onState` `poses` for the desktop wheel: the menu's slots by title, id and reason, and the held id; null as the menu. */
export function desktopPoses(poses: AvatarPoses): { slots: { title: string; id: string | null; reason: string | null }[]; current: string | null } | null {
  const menu = poseMenu(poses);
  return menu && { slots: menu.options.map(({ title, id, reason }) => ({ title, id, reason })), current: menu.current };
}

/** The desktop wheel's pose, as the menu's `setPose`; it rejects with why she did not take it. */
export function wheelPose(poses: AvatarPoses, id: string | null): Promise<void> {
  return poses.set(id, id !== null && poses.locked);
}

/** The menu's pose actions; a failure is logged. */
export function poseMenuActions(poses: AvatarPoses, log: (line: string) => void): { setPose(id: string | null): void; togglePoseLock(): void } {
  const run = (id: string | null, lock: boolean) => {
    poses.set(id, lock).catch((e: unknown) => log(`set_pose id=${id ?? 'null'} lock=${lock} failed: ${e instanceof Error ? e.message : String(e)}`));
  };
  return {
    // A held lock carries over to the next slot; 自动 releases it.
    setPose: (id) => run(id, id !== null && poses.locked),
    togglePoseLock: () => run(poses.current, !poses.locked),
  };
}

/** The poses over the host link with `pose_lock` in config.json;
 *  give the returned poses' `state` the link's onPoseState. */
export function linkPoses(o: {
  link: { on(listener: (e: LinkEvent) => void): () => void; sendSetPose(id: string | null, lock: boolean, onResult?: (r: CommandResult) => void): boolean };
  configPath: string;
  log(line: string): void;
}): AvatarPoses {
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const poses = new AvatarPoses({
    setPose: (id, lock, answer) => o.link.sendSetPose(id, lock, answer),
    lock: (character) => {
      let object: Record<string, unknown>;
      try {
        object = readObject(o.configPath);
      } catch (e) {
        o.log(`pose_lock: config.json unreadable: ${message(e)}`);
        return null;
      }
      const id = (object.pose_lock as Record<string, unknown> | undefined)?.[character];
      return typeof id === 'string' ? id : null;
    },
    setLock: (character, id) => {
      try {
        const object = readObject(o.configPath);
        const all = isObject(object.pose_lock)
          ? { ...object.pose_lock } : {};
        if (id === null) delete all[character];
        else all[character] = id;
        writeObject(o.configPath, { ...object, pose_lock: all });
      } catch (e) {
        o.log(`pose_lock: config.json not written: ${message(e)}`);
      }
    },
  });
  o.link.on((e) => {
    if (e.kind !== 'message' || e.message.type !== 'actions' || e.message.error !== undefined) return;
    const { character, actions } = e.message;
    if (typeof character === 'string' && Array.isArray(actions)) poses.listed(character, actions as ActionRow[]);
  });
  return poses;
}
