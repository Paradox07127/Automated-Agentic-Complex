// The 调整全身 / 调整半身 window over the screen under her foot: her camera, and in 全身 her size and her standing line. Esc and a
// press outside the regions cancel; Return reaches the page, whose number boxes keep their own. Frames are in the placement space
// (y up) unless named DIP.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { Box } from '../../common/c3.ts';
import type { CameraValue } from '../../../../../protocol/ui-bridge/desktop.mts';
import { ResizeMode, SCALE_MAX } from '../../common/avatar-resize.ts';
import { cameraArea, CameraMode, type Framing } from '../../common/camera-model.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import type { Point, Rect, ScreenInfo } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { AvatarPlacer } from '../placement/controller.ts';
import type { AvatarCamera } from './gesture.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import type { PageOps } from '../ops/context.ts';

export type CameraTarget = Pick<AvatarCamera, 'live' | 'cancelled' | 'commit'>;
export type StandingTarget = Pick<AvatarPlacer, 'resizeStart' | 'resizePreview' | 'resizeCommit' | 'followResize'>;

interface CameraOverlayOptions extends OverlayOptions {
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  camera: CameraTarget;
}

const ACTIONS = ['fullBody', 'closeup', 'reset', 'resetStanding', 'commit', 'cancel'] as const;
/** 半身 has no 全身 or 近景, and its size and height are among its camera's. */
const BUST_ACTIONS: readonly (typeof ACTIONS)[number][] = ['reset', 'commit', 'cancel'];
/** What `camera.set` may name: numbers, and `cover` a boolean. */
const FIELDS: readonly (keyof CameraValue)[] = ['yaw', 'pitch', 'zoom', 'distance', 'fov', 'head', 'size', 'rise', 'cover'];

export class CameraOverlayWindow extends InteractiveOverlay<CameraOverlayOptions> {
  readonly states = new PushSource('state');
  private mode: CameraMode | null = null;
  /** Null in 半身. */
  private standing: ResizeMode | null = null;
  private target: StandingTarget | null = null;
  /** Her figure when the panel opened, with her foot and size then, and her foot now. */
  private from: { visual: Rect; foot: Point; scale: number } | null = null;
  private foot: Point = { x: 0, y: 0 };

  get open(): boolean { return this.mode !== null; }

  protected get dragging(): boolean { return this.mode?.dragging === true; }

  /** `visual`: her box in C3 global points; `closeupZoom`: null until the host reports one; `scale`: the size she is on her way to. */
  begin(visual: Box, value: CameraValue, closeupZoom: number | null, framing: Framing, target: StandingTarget, scale?: number): boolean {
    if (this.mode) return true;
    const start = framing === 'full' ? target.resizeStart() : null;
    if (framing === 'full' && !start) return false;
    const visible = start?.visible ?? this.underFoot(visual, this.o.screens())?.visibleFrame;
    if (!visible) return false;
    const win = this.window();
    this.visible = visible;
    const { x, y, w } = start?.frame ?? { x: 0, y: 0, w: 0 };
    this.foot = { x: x + w / 2, y };
    this.from = { visual: this.o.fromC3(visual), foot: this.foot, scale: start?.scale ?? 1 };
    this.mode = new CameraMode(value, closeupZoom, {
      onChange: (v) => {
        this.o.camera.live(v);
        this.push();
      },
      onCommit: (values) => this.o.camera.commit(values),
      onCancel: () => this.o.camera.cancelled(),
      onFinish: () => this.end(),
    }, framing);
    if (start) {
      this.target = target;
      this.standing = new ResizeMode(scale ?? start.scale, start.ground, start.height, {
        onChange: (scale, ground) => {
          target.resizePreview(scale, ground);
          this.push();
        },
        onCommit: (scale, ground) => target.resizeCommit(scale, ground),
      });
      target.followResize((foot) => {
        this.foot = foot;
        this.push();
      });
    }
    this.push();
    this.show(win, visible);
    return true;
  }

  protected ops(): PageOps {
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
      'camera.stand': ([fields]) => {
        const o = asObject(fields), mode = editing();
        if (!this.standing || !o || !Object.entries(o).every(([k, v]) => (k === 'scale' || k === 'ground') && finite(v))) {
          throw new BridgeFailure('invalid_args', `{scale, ground}: finite, each optional; not in ${mode.framing === 'bust' ? 'this' : 'bust'} framing`);
        }
        if (o.scale !== undefined) this.standing.set(o.scale as number);
        if (o.ground !== undefined) this.standing.setGround(o.ground as number);
        return null;
      },
      'camera.act': ([name]) => {
        const mode = editing(), standing = this.standing, actions: readonly unknown[] = standing ? ACTIONS : BUST_ACTIONS;
        if (!actions.includes(name)) throw new BridgeFailure('invalid_args', actions.join(' | '));
        const action = name as (typeof ACTIONS)[number];
        if (action === 'resetStanding') standing!.restoreDefault();
        else if (action === 'cancel') this.cancel();
        else mode[action]();
        // A camera that was not saved threw: her size waits for the next 完成 too.
        if (action === 'commit') standing?.done();
        return null;
      },
    };
  }

  /** Another character came: the size and the line edited here are not hers. */
  leave(): void {
    this.standing = null;
    this.cancel();
  }

  protected cancel(): void {
    this.standing?.cancel();
    this.mode?.cancel();
  }

  private push(): void {
    const { mode: m, from, visible, standing, foot } = this;
    if (!m || !from || !visible) return;
    // Her box grows from her foot and goes with it.
    const grown = (standing?.scale ?? from.scale) / from.scale, k = this.scale(visible), { visual } = from;
    const box = { x: foot.x + (visual.x - from.foot.x) * grown, y: foot.y + (visual.y - from.foot.y) * grown, w: visual.w * grown, h: visual.h * grown };
    this.states.send({ area: cameraArea(placementToCss(box, k), placementToCss(visible, k)), value: m.value, editing: true, closeup: m.closeupZoom !== null,
      framing: m.framing, standing: standing && { scale: standing.scale, ground: standing.ground, minGround: standing.groundMin, maxPercent: SCALE_MAX * 100 } });
  }

  protected end(): void {
    this.mode = null;
    this.standing = null;
    this.target?.followResize(null);
    this.target = null;
    this.release();
  }
}
