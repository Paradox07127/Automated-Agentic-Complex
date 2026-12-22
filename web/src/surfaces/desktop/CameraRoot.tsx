import { useEffect, useRef, useState, type MouseEvent, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type CameraAction, type CameraOverlayState, type CameraValue } from '../../bridge';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { ViewCube } from '../../features/character/ViewCube';
import { coverBarText } from '../../bridge/platformText';
import { Btn, Slider, Switch } from '../../ui';
import { DeskRow, ValueBox } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useNote } from './hooks/useNote';
import { useOwnSize } from './hooks/useOwnSize';
import { useRegions } from './hooks/useRegions';
import { panelBeside } from './resizeLayout';
import styles from './CameraRoot.module.css';

const NOTE_MS = 2500;

/** AvatarCameraModel.pointsPerScrollLine. */
const POINTS_PER_LINE = 10;
/** A camera slider's range and default as the settings schema has them. */
function schema(key: string) {
  const s = SETTINGS.find((r) => r.key === key);
  if (s?.kind !== 'slider') throw new Error(`${key} is not a slider setting`);
  return { min: s.min, max: s.max, initial: s.default };
}
/** Each framing's camera rows (render_camera_*, bust_*). */
const RANGE = {
  full: { yaw: schema('render_camera_yaw'), pitch: schema('render_camera_pitch'), zoom: schema('render_camera_zoom') },
  bust: { yaw: schema('bust_camera_yaw'), pitch: schema('bust_camera_pitch'), fov: schema('bust_camera_fov'), head: schema('bust_head'),
    size: schema('bust_size'), rise: schema('bust_rise') },
};
/** A share as the whole percent the boxes show. */
const pct = (share: number) => Math.round(share * 100);

/** `turn` brought into −180–180 by one whole turn; the cube's faces land at most one turn off. */
const wrapYaw = (turn: number) => (turn > 180 ? turn - 360 : turn < -180 ? turn + 360 : turn);

/** The camera `set` for the cube's `turn` and `tilt`, the tilt kept in the framing's pitch. */
const fromCube = (turn: number, tilt: number, framing: CameraOverlayState['framing']) =>
  ({ yaw: wrapYaw(turn), pitch: clamp(tilt, RANGE[framing].pitch.min, RANGE[framing].pitch.max) });

/** `stack.html#/camera`: 调整镜头 (AvatarCameraOverlayView). Native covers her screen with the page and owns the camera; the
 *  page draws the receiving area over her (drag turns, wheel and pinch zoom) and one panel beside her: the view cube, the
 *  presets, 水平角 / 俯仰 / 远近 (半身: 视场角, 头部高度, then 缩放, 抬高 and 盖住任务栏 set apart as 位置与大小), then 取消 / 完成. Esc is 取消: the camera goes back to what it was before
 *  this session; Enter is 完成. */
export function CameraRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [state, setState] = useState<CameraOverlayState | null>(null);
  const size = useOwnSize(box);
  const [note, setNote] = useNote<'ok' | 'err'>('ok', NOTE_MS);
  useEffect(() => getBridge().camera.onState(setState), []);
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
      void camera.endDrag().catch(fail);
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
  const { yaw, pitch } = RANGE[framing];
  const at = panelBeside(area, { width: window.innerWidth, height: window.innerHeight }, { width: size.w, height: size.h });
  const set = (v: Partial<CameraValue>) => {
    setNote(null);
    void camera.set(v).catch(fail);
  };
  const zoom = pct(value.zoom ?? RANGE.full.zoom.initial);
  const { fov } = RANGE.bust;
  // 全身 and 近景 frame her one way or the other; 半身 has neither.
  const framings: Array<{ value: CameraAction; label: string; disabled: boolean }> = bust ? [] : [
    { value: 'fullBody', label: t('camera.fullBody'), disabled: !editing },
    { value: 'closeup', label: t('camera.closeup'), disabled: !closeup },
  ];
  const yawLabel = t('camera.yaw'), pitchLabel = t('camera.pitch'), zoomLabel = t('camera.zoom'), fovLabel = t('camera.fov'), coverLabel = coverBarText();
  // 半身's box: each a share shown in percent.
  const share = (field: 'head' | 'size' | 'rise', label: string, step: number) => {
    const { initial } = RANGE.bust[field], min = pct(RANGE.bust[field].min), max = pct(RANGE.bust[field].max);
    const now = pct(value[field] ?? initial);
    return (
      <DeskRow label={label} value={<ValueBox label={label} value={now} min={min} max={max} unit="%" onCommit={(p) => set({ [field]: p / 100 })} onNote={setNote} />}>
        <Slider label={label} min={min} max={max} step={step} value={now} defaultValue={pct(initial)} unit="%" onChange={(p) => set({ [field]: p / 100 })} />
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
            turn={value.yaw}
            tilt={value.pitch}
            aim={(turn, tilt) => set(fromCube(turn, tilt, framing))}
            spin={(dx, dy) => void camera.drag(dx, dy).catch(fail)}
            spinEnd={() => void camera.endDrag().catch(fail)}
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
        <DeskRow label={yawLabel} value={<ValueBox label={yawLabel} value={value.yaw} min={yaw.min} max={yaw.max} unit="°" digits={1} onCommit={(yaw) => set({ yaw })} onNote={setNote} />}>
          <Slider label={yawLabel} min={yaw.min} max={yaw.max} step={0.5} value={value.yaw} defaultValue={yaw.initial} unit="°" onChange={(yaw) => set({ yaw })} />
        </DeskRow>
        <DeskRow label={pitchLabel} value={<ValueBox label={pitchLabel} value={value.pitch} min={pitch.min} max={pitch.max} unit="°" digits={1} onCommit={(pitch) => set({ pitch })} onNote={setNote} />}>
          <Slider label={pitchLabel} min={pitch.min} max={pitch.max} step={0.5} value={value.pitch} defaultValue={pitch.initial} unit="°" onChange={(pitch) => set({ pitch })} />
        </DeskRow>
        {bust ? (
          <>
            <DeskRow label={fovLabel} value={<ValueBox label={fovLabel} value={value.fov ?? fov.initial} min={fov.min} max={fov.max} unit="°" onCommit={(fov) => set({ fov })} onNote={setNote} />}>
              <Slider label={fovLabel} min={fov.min} max={fov.max} step={1} value={value.fov ?? fov.initial} defaultValue={fov.initial} unit="°" onChange={(fov) => set({ fov })} />
            </DeskRow>
            {share('head', t('camera.head'), 1)}
            <div className={styles.group} role="group" aria-label={t('ring.place')}>
              {share('size', t('camera.size'), 5)}
              {share('rise', t('camera.rise'), 1)}
              <DeskRow label={coverLabel} value={<Switch size="sm" label={coverLabel} checked={value.cover ?? false} onChange={(cover) => set({ cover })} />} />
            </div>
          </>
        ) : (
          <DeskRow label={zoomLabel} value={<ValueBox label={zoomLabel} value={zoom} min={pct(RANGE.full.zoom.min)} max={pct(RANGE.full.zoom.max)} unit="%" onCommit={(p) => set({ zoom: p / 100 })} onNote={setNote} />}>
            <Slider label={zoomLabel} min={pct(RANGE.full.zoom.min)} max={pct(RANGE.full.zoom.max)} step={5} value={zoom} defaultValue={pct(RANGE.full.zoom.initial)} unit="%" onChange={(p) => set({ zoom: p / 100 })} />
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
