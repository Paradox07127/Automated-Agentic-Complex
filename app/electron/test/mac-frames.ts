import { AvatarPlacer, type PlacementLink } from '../src/main/placement/controller.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import type { A2cMessage } from '../src/common/c3.generated.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

type Asked = { x?: number; y?: number; scale?: number; ground?: number };

/** Her on the Mac's renderer, which takes one `set_placement` a frame: the newest. One it had waiting is answered `busy`. */
export function macFrames(supportDir: string, screen: ScreenInfo, start: { x: number; scale: number }) {
  const her = { scale: start.scale, ground: 0 }, listeners = new Set<(e: LinkEvent) => void>();
  let waiting: { asked: Asked; done?: (r: CommandResult) => void } | null = null;
  const report = () => listeners.forEach((l) => l({ kind: 'message', message: { v: 1, type: 'placement', x: start.x,
    y: screen.visibleFrame.y + her.ground, scale: her.scale, display_id: screen.id, reason: 'set_placement' } as A2cMessage }));
  const link: PlacementLink & { currentCharacter: string | null } = {
    capabilities: [], currentCharacter: 'aster', hidden: false, send: () => true,
    on: (l) => { listeners.add(l); return () => listeners.delete(l); },
    sendSetPlacement: (asked, done) => {
      waiting?.done?.({ ok: false, reason: 'busy' });
      waiting = { asked, done };
      return true;
    },
  };
  const placer = new AvatarPlacer({ link, supportDir, stayInPlace: () => false, keyIdle: () => 60, unitAt: () => 1, mainWindow: () => null,
    space: { fromDip: () => screen.frame, rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p, pointToC3: (p) => p,
      displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [screen] },
    keepClearSources: () => [], groundChanged: () => {}, log: () => {} });
  placer.start();
  report();
  return { placer, her, link,
    /** The renderer shows `character` in her place, at the size and on the line it has. */
    switchTo: (character: string) => {
      link.currentCharacter = character;
      listeners.forEach((l) => l({ kind: 'character', event: { kind: 'changed', id: character } }));
      listeners.forEach((l) => l({ kind: 'message', message: { v: 1, type: 'character_changed', req: 1, id: character, ms: 1 } as A2cMessage }));
    },
    /** The renderer's next frame. */
    frame: () => {
      const taken = waiting;
      if (!taken) return;
      waiting = null;
      her.scale = taken.asked.scale ?? her.scale;
      her.ground = taken.asked.ground ?? her.ground;
      report();
      taken.done?.({ ok: true });
    } };
}
