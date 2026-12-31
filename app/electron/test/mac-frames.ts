import { AvatarPlacer, type PlacementLink } from '../src/main/placement/controller.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import type { A2cMessage } from '../src/common/c3.generated.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

type Asked = { x?: number; y?: number; scale?: number; ground?: number };

/** Her behind the link, which has one `set_placement` out at a time and sends what was asked since as one after its answer. */
export function macFrames(supportDir: string, screen: ScreenInfo, start: { x: number; scale: number }) {
  const her = { scale: start.scale, ground: 0 }, listeners = new Set<(e: LinkEvent) => void>();
  type Out = { asked: Asked; done: ((r: CommandResult) => void)[] };
  let out: Out | null = null, next: Out | null = null;
  const report = () => listeners.forEach((l) => l({ kind: 'message', message: { v: 1, type: 'placement', x: start.x,
    y: screen.visibleFrame.y + her.ground, scale: her.scale, display_id: screen.id, reason: 'set_placement' } as A2cMessage }));
  const link: PlacementLink & { currentCharacter: string | null } = {
    capabilities: [], currentCharacter: 'aster', hidden: false, send: () => true,
    on: (l) => { listeners.add(l); return () => listeners.delete(l); },
    sendSetPlacement: (asked, done = () => {}) => {
      if (out === null) out = { asked, done: [done] };
      else next = { asked: { ...next?.asked, ...asked }, done: [...next?.done ?? [], done] };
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
    /** The renderer's next frames, one for each `set_placement`, until none is out. */
    frame: () => {
      while (out) {
        const taken = out;
        out = next;
        next = null;
        her.scale = taken.asked.scale ?? her.scale;
        her.ground = taken.asked.ground ?? her.ground;
        report();
        for (const done of taken.done) done({ ok: true });
      }
    } };
}
