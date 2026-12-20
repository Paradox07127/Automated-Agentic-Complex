import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CameraAction, type CameraOverlayState, type CameraValue } from '../../bridge';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { ViewCube } from '../../features/character/ViewCube';
import { coverBarText } from '../../bridge/platformText';
import { Btn, Slider, Switch } from '../../ui';
import { clampTo, DeskRow, ValueBox } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import { panelBeside } from './resizeLayout';
import styles from './CameraRoot.module.css';

const NOTE_MS = 2500;

/** AvatarCameraModel.pointsPerScrollLine. */
const POINTS_PER_LINE = 10;
/** The pitch each framing's camera keeps to (render_camera_pitch, bust_camera_pitch). */
const PITCH_MAX = { full: 20, bust: 30 } as const;

/** `turn` brought into −180–180 by one whole turn; the cube's faces land at most one turn off. */
const wrapYaw = (turn: number) => (turn > 180 ? turn - 360 : turn < -180 ? turn + 360 : turn);

/** The cube's turn and tilt for `v`: a positive pitch looks down on her, as the cube's positive tilt shows its top. */
const cubeView = (v: CameraValue) => ({ turn: v.yaw, tilt: v.pitch });

/** The camera `set` for the cube's `turn` and `tilt`, the tilt kept in the framing's pitch. */
const fromCube = (turn: number, tilt: number, framing: CameraOverlayState['framing']) =>
  ({ yaw: wrapYaw(turn), pitch: clampTo(tilt, -PITCH_MAX[framing], PITCH_MAX[framing]) });

/** `stack.html#/camera`: 调整镜头 (AvatarCameraOverlayView). Native covers her screen with the page and owns the camera; the
 *  page draws the receiving area over her (drag turns, wheel and pinch zoom) and one panel beside her: the view cube, the
 *  presets, 水平角 / 俯仰 / 远近 (半身: 视场角, 头部高度, then 缩放, 抬高 and 盖住任务栏 set apart as 位置与大小), then 取消 / 完成. Esc is 取消: the camera goes back to what it was before
 *  this session; Enter is 完成. */
export function CameraRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [state, setState] = useState<CameraOverlayState | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  useEffect(() => getBridge().camera.onState(setState), []);
  useEffect(() => {
    if (note?.kind !== 'ok') return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);
  const fail = (e: unknown) => setNote({ kind: 'err', text: t('camera.actionFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }) });
  const act = (a: CameraAction) => {
    setNote(null);
    void getBridge()
      .camera.act(a)
      .then(() => {
        if (a === 'reset') setNote({ kind: 'ok', text: t('camera.resetDone') });
      }, fail);
  };
  // The shell takes Esc itself once the panel has the keyboard and leaves Enter to the page, where a box keeps its own.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        act('cancel');
      } else if (e.key === 'Enter' && !(e.target instanceof Element && e.target.closest('button, input'))) {
        e.preventDefault();
        act('commit');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && (el.offsetWidth !== size.width || el.offsetHeight !== size.height)) setSize({ width: el.offsetWidth, height: el.offsetHeight });
  });
  const camera = getBridge().camera;

  const drag = (e: MouseEvent) => {
    if (e.button !== 0) return;
    let last = { x: e.clientX, y: e.clientY };
    const move = (m: globalThis.MouseEvent) => {
      void camera.drag(m.clientX - last.x, m.clientY - last.y).catch(fail);
      last = { x: m.clientX, y: m.clientY };
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      void camera.endDrag().catch(() => {});
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  // Chromium reports a trackpad pinch as a wheel with ctrlKey. In bust both move the camera nearer her face.
  const wheel = (e: WheelEvent) => {
    if (e.ctrlKey) void camera.magnify(-e.deltaY / 100).catch(fail);
    else void camera.scroll(-e.deltaY * (e.deltaMode === 1 ? POINTS_PER_LINE : 1)).catch(fail);
  };

  if (!state) return <div ref={ref} className={styles.root} />;
  const { area, editing, closeup, value, framing } = state;
  const bust = framing === 'bust';
  const pitchMax = PITCH_MAX[framing];
  const at = panelBeside(area, { width: window.innerWidth, height: window.innerHeight }, size);
  const set = (v: Partial<CameraValue>) => {
    setNote(null);
    void camera.set(v).catch(fail);
  };
  const view = cubeView(value);
  const zoom = Math.round((value.zoom ?? 1) * 100);
  // 全身 and 近景 frame her one way or the other; 半身 has neither.
  const framings: Array<{ value: CameraAction; label: string; disabled: boolean }> = bust ? [] : [
    { value: 'fullBody', label: t('camera.fullBody'), disabled: !editing },
    { value: 'closeup', label: t('camera.closeup'), disabled: !closeup },
  ];
  const yawLabel = t('camera.yaw'), pitchLabel = t('camera.pitch'), zoomLabel = t('camera.zoom'), fovLabel = t('camera.fov'), coverLabel = coverBarText();
  // 半身's box: each a share shown in percent.
  const share = (field: 'head' | 'size' | 'rise', label: string, min: number, max: number, step: number, initial: number) => {
    const now = Math.round((value[field] ?? initial) * 100);
    return (
      <DeskRow label={label} value={<ValueBox label={label} value={now} min={min} max={max} unit="%" onCommit={(p) => set({ [field]: p / 100 })} />}>
        <Slider label={label} min={min} max={max} step={step} value={now} defaultValue={initial * 100} unit="%" onChange={(p) => set({ [field]: p / 100 })} />
      </DeskRow>
    );
  };
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      <div
        role="application"
        aria-label={t('camera.area')}
        className={styles.area}
        data-region
        style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
        onMouseDown={drag}
        onWheel={wheel}
      />
      <section ref={box} className={panel.panel} data-region data-side={at.side} aria-label={t('camera.title')} style={{ left: at.x, top: at.y }}>
        <div className={styles.top}>
          <ViewCube
            className={styles.cube}
            turn={view.turn}
            tilt={view.tilt}
            aim={(turn, tilt) => set(fromCube(turn, tilt, framing))}
            spin={(dx, dy) => void camera.drag(dx, dy).catch(fail)}
            spinEnd={() => void camera.endDrag().catch(() => {})}
          />
          <div className={styles.presets} role="group" aria-label={t('camera.presets')}>
            {framings.map((f) => (
              <Btn key={f.value} variant="text" size="sm" disabled={f.disabled} onClick={() => act(f.value)}>
                {f.label}
              </Btn>
            ))}
            <Btn variant="text" size="sm" disabled={!editing} onClick={() => act('reset')}>
              {t('camera.reset')}
            </Btn>
          </div>
        </div>
        <DeskRow label={yawLabel} value={<ValueBox label={yawLabel} value={value.yaw} min={-180} max={180} unit="°" digits={1} onCommit={(yaw) => set({ yaw })} />}>
          <Slider label={yawLabel} min={-180} max={180} step={0.5} value={value.yaw} defaultValue={0} unit="°" onChange={(yaw) => set({ yaw })} />
        </DeskRow>
        <DeskRow label={pitchLabel} value={<ValueBox label={pitchLabel} value={value.pitch} min={-pitchMax} max={pitchMax} unit="°" digits={1} onCommit={(pitch) => set({ pitch })} />}>
          <Slider label={pitchLabel} min={-pitchMax} max={pitchMax} step={0.5} value={value.pitch} defaultValue={0} unit="°" onChange={(pitch) => set({ pitch })} />
        </DeskRow>
        {bust ? (
          <>
            <DeskRow label={fovLabel} value={<ValueBox label={fovLabel} value={value.fov ?? 35} min={20} max={60} unit="°" onCommit={(fov) => set({ fov })} />}>
              <Slider label={fovLabel} min={20} max={60} step={1} value={value.fov ?? 35} defaultValue={35} unit="°" onChange={(fov) => set({ fov })} />
            </DeskRow>
            {share('head', t('camera.head'), 40, 75, 1, 0.62)}
            <div className={styles.group} role="group" aria-label={t('ring.place')}>
              {share('size', t('camera.size'), 50, 200, 5, 1)}
              {share('rise', t('camera.rise'), 0, 70, 1, 0)}
              <DeskRow label={coverLabel} value={<Switch size="sm" label={coverLabel} checked={value.cover ?? false} onChange={(cover) => set({ cover })} />} />
            </div>
          </>
        ) : (
          <DeskRow label={zoomLabel} value={<ValueBox label={zoomLabel} value={zoom} min={100} max={400} unit="%" onCommit={(p) => set({ zoom: p / 100 })} />}>
            <Slider label={zoomLabel} min={100} max={400} step={5} value={zoom} defaultValue={100} unit="%" onChange={(p) => set({ zoom: p / 100 })} />
          </DeskRow>
        )}
        {note && (
          <p className={note.kind === 'err' ? panel.err : panel.note} role={note.kind === 'err' ? 'alert' : 'status'}>
            {note.text}
          </p>
        )}
        <div className={panel.foot}>
          <Btn size="sm" variant="secondary" kbd="esc" onClick={() => act('cancel')}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn size="sm" variant="primary" disabled={!editing} onClick={() => act('commit')}>
            {t('common:actions.finish')}
          </Btn>
        </div>
      </section>
    </div>
  );
}
