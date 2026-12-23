import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { type DesktopActionPorts, ritualFailure } from '../../common/desktop-action.ts';
import type { Actions } from '../../common/c3.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { parseJson } from '../../common/json.ts';
import type { ClickEvent, RightDragEvent } from '../renderer/link.ts';
import { giftAction } from '../../../../../protocol/ui-bridge/desktop.mts';
import { localIso } from '../../../../../protocol/ui-bridge/time.mts';

/** Outlasts the renderer's 350 ms double-click window, so a double click's first half never asks. */
const RUN_END_MS = 800;
const MAX_COUNT = 20;

interface InteractionOptions {
  request: AgentdApi['text'];
  settings(): Record<string, unknown>;
  saveSettings(changes: Record<string, string>): Promise<{ error?: string }>;
  link: {
    clickThroughAll: boolean;
    readonly currentCharacter: string | null;
    actions(character: string): Promise<Actions>;
    playAction(character: string, id: string, speed: number, loop: boolean): Promise<void>;
  } | null;
  desktop(): { readonly quickInputOpen: boolean; openQuickInput(): void; notice(text: string): void; pushState(): void } | null;
  openSessions(): void;
  onContextMenu(at: { x: number; y: number }, held: boolean): void;
  onRingPointer(phase: 'move' | 'up', at: { x: number; y: number }): void;
  clickThroughChanged(): void;
  log(line: string): void;
}

interface Interaction {
  click(e: ClickEvent): void;
  rightDrag(e: RightDragEvent): void;
  actions: Required<Pick<DesktopActionPorts, 'claimRitual' | 'gift' | 'freeRoam' | 'framing' | 'clickThroughAll'>>;
}

export function interactionShell(o: InteractionOptions): Interaction {
  let clicks = 0, asking = false, run: ReturnType<typeof setTimeout> | undefined;

  const claimRitual = async (count: number | null, region: string | null): Promise<string | null> => {
    const now = Date.now();
    const json: Record<string, unknown> = { at: localIso(now, new Date(now).getTimezoneOffset()) };
    if (count !== null) json.count = count;
    if (region !== null) json.region = region;
    const reply = await o.request('POST', '/interaction/tap', json).catch(() => null), status = reply?.status ?? 0;
    o.log(`RITUAL tap status=${status}`);
    return ritualFailure(status, reply && parseJson(reply.body), count);
  };

  const leftClicked = (region: string | null) => {
    clicks += 1;
    clearTimeout(run);
    run = setTimeout(() => {
      if (clicks === 0) return;
      const count = Math.min(clicks, MAX_COUNT);
      clicks = 0;
      if (!asking) {
        asking = true;
        void claimRitual(count, count === 1 ? region : null).then((failure) => {
          asking = false;
          if (failure !== null) o.desktop()?.notice(failure);
        });
      }
      const desktop = o.desktop();
      if (o.settings().avatar_click === 'quick_input' && desktop && !desktop.quickInputOpen) desktop.openQuickInput();
    }, RUN_END_MS);
  };

  const changed = () => new Error(i18n.t('appMain:interaction.changed'));

  const toggle = async (key: string, row: string, on: string, off: string) => {
    const r = await o.saveSettings({ [row]: o.settings()[key] !== on ? on : off });
    if (r.error !== undefined) throw new BridgeFailure('failed', r.error);
    o.desktop()?.pushState();
  };

  const rightClicked = (at: { x: number; y: number }, held: boolean) => {
    void o.request('POST', '/interaction/record', { kind: 'wheel' }).then((r) => r.status, () => 0).then((status) => {
      if (status !== 204) o.log(`RECORD kind=wheel status=${status}`);
    });
    o.onContextMenu(at, held);
  };

  return {
    click: (e) => {
      if (e.kind === 'left') leftClicked(e.region);
      else if (e.kind === 'double') {
        clicks = Math.max(clicks - 1, 0);
        o.openSessions();
      } else rightClicked(e.at, false);
    },
    rightDrag: (e) => (e.phase === 'down' ? rightClicked(e.at, true) : o.onRingPointer(e.phase, e.at)),
    actions: {
      claimRitual: () => claimRitual(null, null),
      gift: async () => {
        const link = o.link;
        if (!link) throw new Error(i18n.t('appMain:shared.noLink'));
        const character = link.currentCharacter;
        if (character === null) throw changed();
        const list = await link.actions(character);
        if (link.currentCharacter !== character || list.character !== character) throw changed();
        const gift = giftAction(list.actions);
        if (!gift || gift.missing !== null) throw new Error(gift?.missing ?? i18n.t('appMain:interaction.noGift'));
        if (gift.section === 'move') throw new Error(i18n.t('appMain:shared.notPlayable'));
        await link.playAction(character, gift.id, 1, false);
        void o.request('POST', '/interaction/gift', { action_id: gift.id }).then((r) => r.status, () => 0).then((status) => {
          if (status !== 202) o.log(`GIFT action_id=${gift.id} status=${status}`);
        });
      },
      freeRoam: () => toggle('stay_mode', 'beh.stay', 'stay', 'roam'),
      framing: () => toggle('framing', 'beh.framing', 'bust', 'full'),
      clickThroughAll: () => {
        const link = o.link;
        if (!link) return o.log('CLICK_THROUGH source=desktop: no avatar link (config failed)');
        const on = !link.clickThroughAll;
        link.clickThroughAll = on;
        o.log(`CLICK_THROUGH ${on ? 'on' : 'off'} source=desktop`);
        o.clickThroughChanged();
      },
    },
  };
}
