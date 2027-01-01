import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { type DesktopActionPorts, tapFailure } from '../../common/desktop-action.ts';
import type { Actions } from '../../common/c3.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { parseJson } from '../../common/json.ts';
import type { ClickEvent, RightDragEvent } from '../renderer/link.ts';
import { giftAction, type Gift } from '../../../../../protocol/ui-bridge/desktop.mts';

/** Outlasts the renderer's 350 ms double-click window, so a double click's first half never asks. */
const RUN_END_MS = 800;
const MAX_COUNT = 20;

interface InteractionOptions {
  request: AgentdApi['text'];
  settings(): Record<string, unknown>;
  saveSettings(changes: Record<string, string | boolean>): Promise<{ error?: string }>;
  link: {
    readonly currentCharacter: string | null;
    /** She dances or follows a video: her clicks do nothing but open the wheel. */
    readonly performing: boolean;
    actions(character: string): Promise<Actions>;
    playAction(character: string, id: string, speed: number, loop: boolean): Promise<void>;
  };
  desktop(): { readonly quickInputOpen: boolean; openQuickInput(): string; closeQuickInput(inputId: string): void; notice(text: string): void; pushState(): void } | null;
  /** The gifts the app has pictures of. */
  gifts(): readonly Gift[];
  openChat(): void;
  onContextMenu(at: { x: number; y: number }, held: boolean): void;
  onRingPointer(phase: 'move' | 'up', at: { x: number; y: number }): void;
  log(line: string): void;
}

interface Interaction {
  click(e: ClickEvent): void;
  rightDrag(e: RightDragEvent): void;
  actions: Required<Pick<DesktopActionPorts, 'gift' | 'freeRoam' | 'framing'>>;
}

export function interactionShell(o: InteractionOptions): Interaction {
  let run: ReturnType<typeof setTimeout> | undefined;
  let taps: { character: string; count: number; asking: boolean } | null = null;
  /** The last left click opened 快速输入: a double click's first half, unless the user meant it. */
  let opened: string | null = null;

  const tap = async (character: string, count: number, region: string | null): Promise<string | null> => {
    const json: Record<string, unknown> = { character_id: character, count };
    if (region !== null) json.region = region;
    const reply = await o.request('POST', '/interaction/tap', json).catch(() => null), status = reply?.status ?? 0;
    o.log(`TAP status=${status}`);
    return tapFailure(status, reply && parseJson(reply.body));
  };

  const leftClicked = (region: string | null) => {
    const desktop = o.desktop();
    if (o.settings().avatar_click === 'quick_input' && desktop) {
      opened = desktop.quickInputOpen ? null : desktop.openQuickInput();
      return;
    }
    const character = o.link.currentCharacter;
    if (!character) return;
    if (taps?.character !== character) taps = { character, count: 0, asking: false };
    const group = taps;
    group.count += 1;
    clearTimeout(run);
    run = setTimeout(() => {
      const count = Math.min(group.count, MAX_COUNT);
      group.count = 0;
      if (!count || group.asking || o.link.performing || o.link.currentCharacter !== character) return;
      group.asking = true;
      void tap(character, count, count === 1 ? region : null).then((failure) => {
        group.asking = false;
        if (failure !== null && group === taps && o.link.currentCharacter === character) o.desktop()?.notice(failure);
      });
    }, RUN_END_MS);
  };

  const changed = () => new BridgeFailure('failed', i18n.t('appMain:interaction.changed'));

  const save = async (rows: Record<string, string | boolean>) => {
    const r = await o.saveSettings(rows);
    if (r.error !== undefined) throw new BridgeFailure(r.error, 'settings.save');
    o.desktop()?.pushState();
  };

  return {
    click: (e) => {
      if (e.kind === 'right') return o.onContextMenu(e.at, false);
      if (o.link.performing) return;
      if (e.kind === 'left') leftClicked(e.region);
      else {
        if (taps?.count) taps.count -= 1;
        if (opened) o.desktop()?.closeQuickInput(opened);
        opened = null;
        o.openChat();
      }
    },
    rightDrag: (e) => (e.phase === 'down' ? o.onContextMenu(e.at, true) : o.onRingPointer(e.phase, e.at)),
    actions: {
      gift: async (id) => {
        const picked = id === null ? undefined : o.gifts().find((g) => g.id === id);
        if (id !== null && !picked) throw new BridgeFailure('invalid_args', 'a gift id');
        const { link } = o, character = link.currentCharacter;
        if (character === null) throw changed();
        const list = await link.actions(character);
        if (link.currentCharacter !== character || list.character !== character) throw changed();
        const gift = giftAction(list.actions);
        if (!gift || gift.missing !== null) throw new BridgeFailure('failed', gift?.missing ?? i18n.t('appMain:interaction.noGift'));
        if (gift.section === 'move') throw new BridgeFailure('failed', i18n.t('appMain:shared.notPlayable'));
        await link.playAction(character, gift.id, 1, false);
        if (link.currentCharacter !== character) throw changed();
        const named = picked && { gift: { name: picked.name, about: picked.about, pick: picked.pick, topics: picked.topics } };
        void o.request('POST', '/interaction/gift', { character_id: character, action_id: gift.id, ...named }).then((r) => r.status, () => 0).then((status) => {
          if (status === 202) return;
          o.log(`GIFT action_id=${gift.id} status=${status}`);
          o.desktop()?.notice(i18n.t(status === 409 ? 'appMain:interaction.changed' : 'appMain:interaction.giftReplyUnknown'));
        });
      },
      freeRoam: () => save({ 'beh.stay': o.settings().stay_mode !== 'stay' ? 'stay' : 'roam' }),
      framing: (to) => save(to === 'full' ? { 'beh.framing': 'full' } : { 'beh.framing': 'bust', 'rnd.bustWindow': to === 'window' }),
    },
  };
}
