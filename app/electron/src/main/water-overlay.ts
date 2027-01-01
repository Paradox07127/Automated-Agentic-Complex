// 射流无人机's window over the screen under her foot: `stack.html#/water` aims the drone's water at the pointer, this side tells the renderer while it
// lands on her. The page closes it once the drone has left.
import type { WaterState } from '../../../../protocol/ui-bridge/desktop.mts';
import { BridgeFailure } from '../common/bridge.ts';
import { type Box, UNHEARD } from '../common/c3.ts';
import type { C2a } from '../common/c3.generated.ts';
import type { ScreenInfo } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions } from './interactive-overlay.ts';
import type { PageOps } from './ops/context.ts';
import { watch } from './ops/events.ts';
import type { HostLink } from './renderer/link.ts';

/** Points around her outline the jet still wets. */
const JET = 6;
/** Milliseconds after water last reached her in which more of it still counts as spraying her: she is dodging. Later water is a splash of its own. */
const DODGES_MS = 3000;
/** Seconds of being sprayed between two reports of it. */
const REPORTS_S = 5;

export interface WaterPorts {
  link: Pick<HostLink, 'on' | 'sendSpray'>;
  /** A point of the placement space on her, and the age of her outline in seconds; null before the first. */
  outline(at: { x: number; y: number }, grow: number): { hit: boolean; age: number | null };
  /** Its plug-in is on and she is on the desktop. */
  welcome(): boolean;
  /** `splash`: water reached her anew. `spraying`: it goes on. `seconds`: how long she has been sprayed in this opening. */
  tell(kind: 'splash' | 'spraying', seconds: number): void;
}

/** No `presses`: the whole page is the aiming area. */
interface WaterOverlayOptions extends Omit<OverlayOptions, 'presses'>, WaterPorts {
  screens(): ScreenInfo[];
  figure(): Box | null;
}

type Aim = { x: number; y: number; from: C2a['spray']['from'] };

export class WaterOverlayWindow extends InteractiveOverlay<WaterOverlayOptions> {
  private readonly states = new PushSource('state');
  private state: WaterState | null = null;
  /** Where the water goes, in page points; null while none comes out. */
  private aim: Aim | null = null;
  /** What the renderer was told last. */
  private sent: C2a['spray']['from'] | null = null;
  /** How long this character has been sprayed in this opening, when water last reached her and when the clock last went on, milliseconds. */
  private sprayed = 0;
  private hitAt = -Infinity;
  private tickedAt = 0;

  constructor(options: WaterOverlayOptions) {
    super(options);
    options.link.on((e) => {
      if (e.kind === 'message' && e.message.type === 'character_changed') this.begin();
      else if (e.kind === 'lost') {
        this.sent = null;
        if (this.open) this.end();
      }
    });
  }

  get open(): boolean { return this.state !== null; }
  protected override get dragging(): boolean { return this.pressing; }

  /** Opens it, or puts it away. */
  toggle(): void {
    if (this.open) return this.end();
    const figure = this.o.figure(), v = this.underFoot(figure, this.o.screens())?.visibleFrame;
    if (!figure || !v || !this.o.welcome()) return;
    const win = this.window();
    this.visible = v;
    this.begin();
    this.push({ her: this.toPage(this.o.fromC3(figure))!, landing: false });
    this.show(win, v);
    // Esc is the page's before the first press, too.
    win.setFocusable(true);
    win.focus();
  }

  /** She left, or the plug-in went off. */
  changed(): void { if (this.open && !this.o.welcome()) this.end(); }

  /** Over the display she is on now. */
  screensChanged(): void {
    if (!this.open) return;
    const v = this.underFoot(this.o.figure(), this.o.screens())?.visibleFrame;
    if (!v) return this.end();
    this.visible = v;
    this.window().setBounds(this.o.toDip(v));
  }

  private begin(): void {
    this.sprayed = 0;
    this.hitAt = -Infinity;
    this.tickedAt = performance.now();
  }

  private push(state: WaterState): void {
    this.states.send(this.state = state);
  }

  /** She moves under a pointer that rests, so this goes by the clock, not by the page's word. */
  override tick(): void {
    super.tick();
    const { aim, state, visible: v } = this;
    if (!state || !v) return;
    let landing = false;
    if (aim) {
      const k = this.scale(), { hit, age } = this.o.outline({ x: v.x + aim.x * k, y: v.y + v.h - aim.y * k }, JET * k);
      landing = hit && age !== null && age < UNHEARD;
    }
    this.land(landing && aim ? aim.from : null);
    // The link can go as it is told.
    if (!this.open) return;
    if (landing !== state.landing) this.push({ ...state, landing });
    this.count(landing);
  }

  private count(landing: boolean): void {
    const now = performance.now(), passed = now - this.tickedAt, anew = now - this.hitAt > DODGES_MS;
    this.tickedAt = now;
    if (landing) {
      if (anew) this.o.tell('splash', Math.floor(this.sprayed / 1000));
      this.hitAt = now;
    }
    if (!this.aim || anew) return;
    const step = REPORTS_S * 1000, before = Math.floor(this.sprayed / step);
    this.sprayed += passed;
    const after = Math.floor(this.sprayed / step);
    if (after > before) this.o.tell('spraying', after * REPORTS_S);
  }

  private land(from: C2a['spray']['from'] | null): void {
    const before = this.sent;
    if (from === before) return;
    this.sent = from;
    this.o.link.sendSpray({ landing: from !== null, from: from ?? before! });
  }

  protected ops(): PageOps {
    return {
      'water.onState': watch('water.onState', this.states),
      'water.spray': ([at]) => {
        const a = at as Aim | null;
        if (a !== null && !(finite(a?.x, a?.y) && (a.from === 'left' || a.from === 'right'))) throw new BridgeFailure('invalid_args', '{ x, y, from } or null');
        this.aim = a;
        this.tick();
        return null;
      },
      'water.close': () => {
        this.end();
        return null;
      },
    };
  }

  /** A page that is gone or hung. */
  protected cancel(): void { this.end(); }

  protected end(): void {
    this.aim = null;
    this.land(null);
    this.state = null;
    this.visible = null;
    this.release();
  }
}
