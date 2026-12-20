// 调整镜头's window: `stack.html#/camera` in a transparent overlay over the visible frame
// of the screen under her foot, shown without taking the front app. Only the receiving area and the panel the page
// reports take the pointer; Esc and a press outside them cancel; Return reaches the page, whose number boxes keep their own
// and which finishes otherwise. Only this page gets the `camera.*` ops.
// Frames are in the placement space (y up) unless named DIP.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import type { Box } from '../../common/c3.ts';
import { cameraArea, CameraMode, type CameraValue, type Framing } from '../../common/camera-model.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import type { PageSession } from '../../common/page.ts';
import { type ScreenInfo, screenUnderFoot } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions, type Region } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { AvatarCamera, CameraOverlay } from './gesture.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

/** What camera mode's values go to. */
export type CameraTarget = Pick<AvatarCamera, 'live' | 'cancelled' | 'commit'>;

export interface CameraOverlayOptions extends OverlayOptions {
  /** `stack.html#/camera`. */
  url: string;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  camera: CameraTarget;
}

const ACTIONS = ['fullBody', 'closeup', 'reset', 'commit', 'cancel'] as const;
/** 半身 has no 全身 or 近景. */
const BUST_ACTIONS: readonly (typeof ACTIONS)[number][] = ['reset', 'commit', 'cancel'];
/** What `camera.set` may name: numbers, and `cover` a boolean. */
const FIELDS: readonly (keyof CameraValue)[] = ['yaw', 'pitch', 'zoom', 'distance', 'fov', 'head', 'size', 'rise', 'cover'];

export class CameraOverlayWindow extends InteractiveOverlay<CameraOverlayOptions> implements CameraOverlay {
  /** `camera.onState`: the area, the value and what the buttons may do; the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private mode: CameraMode | null = null;
  private area: Region | null = null;

  get open(): boolean { return this.mode !== null; }

  protected get dragging(): boolean { return this.mode?.dragging === true; }

  begin(visual: Box, value: CameraValue, closeupZoom: number | null, framing: Framing): void {
    if (this.mode) return;
    const figure = this.o.fromC3(visual);
    const screen = screenUnderFoot(figure, this.o.screens());
    if (!screen) return;
    const win = this.window();
    const visible = this.visible = screen.visibleFrame;
    const k = this.scale(visible);
    this.area = cameraArea(placementToCss(figure, k), placementToCss(visible, k));
    this.mode = new CameraMode(value, closeupZoom, {
      onChange: (v) => {
        this.o.camera.live(v);
        this.push();
      },
      onCommit: (v) => this.o.camera.commit(v, framing),
      onCancel: () => this.o.camera.cancelled(),
      onFinish: () => this.end(),
    }, framing);
    this.push();
    this.show(win, visible);
  }

  protected ops(): Record<string, Handler<PageSession>> {
    const editing = (): CameraMode => {
      if (!this.mode) throw new BridgeFailure('failed', i18n.t('appMain:camera.ended'));
      return this.mode;
    };
    const numbers = (args: unknown[], n: number, what: string): number[] => {
      if (!finite(...args.slice(0, n)) || args.length < n) throw new BridgeFailure('invalid_args', what);
      return args.slice(0, n) as number[];
    };
    return {
      'camera.onState': watch('camera.onState', this.states),
      'camera.drag': (args) => {
        const [dx, dy] = numbers(args, 2, 'dx, dy: finite page points, y down');
        editing().drag(dx!, -dy!);
        return null;
      },
      'camera.endDrag': () => {
        editing().endDrag();
        return null;
      },
      'camera.scroll': (args) => {
        editing().scroll(numbers(args, 1, 'deltaY: finite points, positive zooms in')[0]!);
        return null;
      },
      'camera.magnify': (args) => {
        editing().magnify(numbers(args, 1, 'magnification: finite')[0]!);
        return null;
      },
      'camera.set': ([fields]) => {
        const o = asObject(fields);
        if (!o || !Object.entries(o).every(([k, v]) => (FIELDS as readonly string[]).includes(k) && (k === 'cover' ? typeof v === 'boolean' : finite(v)))) {
          throw new BridgeFailure('invalid_args', `{${FIELDS.join(', ')}}: finite, cover a boolean, each optional`);
        }
        editing().set(o as Partial<CameraValue>);
        return null;
      },
      'camera.act': ([name]) => {
        const actions: readonly unknown[] = this.mode?.framing === 'bust' ? BUST_ACTIONS : ACTIONS;
        if (!actions.includes(name)) throw new BridgeFailure('invalid_args', actions.join(' | '));
        editing()[name as (typeof ACTIONS)[number]]();
        return null;
      },
    };
  }

  protected key(name: string): boolean {
    if (name !== 'Escape') return false;
    this.cancel();
    return true;
  }

  protected cancel(): void {
    this.mode?.cancel();
  }

  private push(): void {
    const m = this.mode;
    if (!m || !this.area) return;
    this.states.send({ area: this.area, value: m.value, editing: m.phase === 'editing', closeup: m.closeupEnabled, framing: m.framing });
  }

  /** Leaves camera mode without committing or reverting and destroys the transient overlay window. */
  protected end(): void {
    this.mode = null;
    this.release();
  }
}
