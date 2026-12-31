// A wheel selection plays once. Only the renderer reports which pose is still playing.
import { i18n } from '../../common/i18n.ts';
import type { ActionRow } from '../../common/c3.ts';
import { WEAPON } from '../../common/placement.ts';
import type { CommandResult, HostLink, PoseState } from '../renderer/link.ts';
import type { PhotoPose } from '../../../../../protocol/ui-bridge/desktop.mts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** `actions[].pose`, in menu order. */
const POSE_SLOTS = ['stand', 'akimbo', 'sit', 'floor', 'lie', 'photo', WEAPON] as const;

interface PoseSlot {
  slot: (typeof POSE_SLOTS)[number];
  /** The pose row's action id; null when the character has no row for this slot. */
  id: string | null;
  /** Why the slot cannot be chosen in any framing; null when it can. */
  reason: string | null;
  fitsBust: boolean;
}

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

interface PoseOptions { link: Pick<HostLink, 'on' | 'sendSetPose' | 'hiddenLayers'>; log(line: string): void }

export class AvatarPoses {
  private readonly o: PoseOptions;
  /** The character of the last list; a `pose_state` of another is dropped. */
  private character: string | null = null;
  slots: PoseSlot[] = [];
  /** From the last `pose_state`: the held row's id, null when she is automatic. */
  current: string | null = null;

  constructor(o: PoseOptions) {
    this.o = o;
    o.link.on((e) => {
      if (e.kind === 'layers' && this.current !== null && this.current === this.weapon()?.id && this.weaponHidden) {
        void this.set(null).catch((x: unknown) => o.log(`pose: her weapon is not put away: ${errorText(x)}`));
      }
      // The next renderer starts automatic and tells only of a change.
      if (e.kind === 'lost') this.current = null;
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
    }
    this.character = character;
    this.slots = POSE_SLOTS.map((slot) => {
      const row = actions.find((a) => a.pose === slot);
      return row ? { slot, id: row.id, reason: row.missing, fitsBust: row.fits_bust } : { slot, id: null, reason: i18n.t('appMain:pose.noRow'), fitsBust: false };
    });
  }

  async set(id: string | null): Promise<void> {
    const reply = await new Promise<CommandResult>((resolve) => {
      if (this.character === null || !this.o.link.sendSetPose(id, resolve)) resolve({ ok: false, reason: 'unsupported' });
    });
    if (!reply.ok) throw new Error(failureText(reply.reason));
  }

  /** Drops a state of a character other than the last list's. */
  state(s: PoseState): void {
    if (s.character !== this.character) return;
    this.current = s.id;
  }
}

/** Why the renderer refuses the slot's pose, in `bust` framing or not; null when it takes it. */
const refused = (s: PoseSlot, bust: boolean): string | null => s.reason ?? (bust && !s.fitsBust ? i18n.t('appMain:pose.notInBust') : null);

/** The poses 拍照 offers: those she can take now. */
export const photoPoses = (poses: AvatarPoses, bust: boolean): PhotoPose[] => poses.slots
  .filter((s) => s.id !== null && refused(s, bust) === null && (s.slot !== WEAPON || !poses.weaponHidden))
  .map((s) => ({ id: s.id!, title: i18n.t(`appMain:pose.titles.${s.slot}`) }));

/** `desktop.onState` `poses` for the desktop wheel; null when no slot has a row, as the avatar then did not list `poses`. */
export function desktopPoses(poses: AvatarPoses, bust: boolean): { slots: { title: string; id: string | null; reason: string | null }[]; current: string | null } | null {
  if (!poses.slots.some((s) => s.id !== null)) return null;
  const armed = poses.weaponHidden ? undefined : poses.weapon();
  return {
    slots: poses.slots.filter((s) => s.slot !== WEAPON || s === armed).map((s) => (s === armed && s.id === poses.current
      // Automatic again, she puts it away.
      ? { title: i18n.t('appMain:pose.stow'), id: null, reason: null }
      : { title: i18n.t(`appMain:pose.titles.${s.slot}`), id: s.id, reason: refused(s, bust) })),
    current: poses.current,
  };
}
