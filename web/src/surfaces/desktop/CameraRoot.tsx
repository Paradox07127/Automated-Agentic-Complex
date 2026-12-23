import { useEffect, useRef, useState, type MouseEvent, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type CameraAction, type CameraOverlayState, type CameraValue } from '../../bridge';
import { coverBarText } from '../../bridge/platformText';
import { ViewCube } from '../../features/character/ViewCube';
import { Btn, Slider, Switch } from '../../ui';
import { DeskRow, NoteLine, ValueBox } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useNote } from './hooks/useNote';
import { useOwnSize } from './hooks/useOwnSize';
import { useRegions } from './hooks/useRegions';
import { reasonText } from './reason';
import { panelBeside } from './resizeLayout';
import styles from './CameraRoot.module.css';

/** AvatarCameraModel.pointsPerScrollLine. */
const POINTS_PER_LINE = 10;

/** A camera slider's range and default as the settings schema has them. */
function schema(key: string) {
  const s = SETTINGS.find((r) => r.key === key);
  if (s?.kind !== 'slider') throw new Error(`${key} is not a slider setting`);
  return { min: s.min, max: s.max, initial: s.default };
}
type Field = 'yaw' | 'pitch' | 'zoom' | 'fov' | 'head' | 'size' | 'rise';
const RANGE: Record<CameraOverlayState['framing'], Partial<Record<Field, ReturnType<typeof schema>>>> = {
  full: { yaw: schema('render_camera_yaw'), pitch: schema('render_camera_pitch'), zoom: schema('render_camera_zoom') },
  bust: { yaw: schema('bust_camera_yaw'), pitch: schema('bust_camera_pitch'), fov: schema('bust_camera_fov'), head: schema('bust_head'),
    size: schema('bust_size'), rise: schema('bust_rise') },
};

/** `stack.html#/camera`: 调整镜头. Native covers her screen with the page and owns the camera; the page draws the receiving area
 *  over her (drag turns, wheel and pinch zoom) and one panel beside her. Esc is the shell's 取消; Enter is 完成. */
export function CameraRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [state, setState] = useState<CameraOverlayState | null>(null);
  const size = useOwnSize(box);
  const [note, setNote] = useNote();
  const camera = getBridge().camera;
  useEffect(() => camera.onState(setState), []);
  const fail = (e: unknown) => setNote({ kind: 'err', text: t('camera.actionFailed', { reason: reasonText(e) }) });
  const act = (a: CameraAction) => {
    setNote(null);
    void camera.act(a).then(() => a === 'reset' && setNote({ kind: 'ok', text: t('camera.resetDone') }), fail);
  };
  // The shell takes Esc itself once the panel has the keyboard and leaves Enter to the page, where a box keeps its own.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !(e.target instanceof Element && e.target.closest('button, input'))) {
        e.preventDefault();
        act('commit');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);

  const drag = (e: MouseEvent) => {
    if (e.button !== 0) return;
    let last = { x: e.clientX, y: e.clientY };
    const move = (m: globalThis.MouseEvent) => {
      void camera.drag(m.clientX - last.x, m.clientY - last.y).catch(fail);
      last = { x: m.clientX, y: m.clientY };
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      void camera.endDrag().catch(fail);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up, { once: true });
  };
  // Chromium reports a trackpad pinch as a wheel with ctrlKey. In bust both move the camera nearer her face.
  const wheel = (e: WheelEvent) => {
    if (e.ctrlKey) void camera.magnify(-e.deltaY / 100).catch(fail);
    else void camera.scroll(-e.deltaY * (e.deltaMode === 1 ? POINTS_PER_LINE : 1)).catch(fail);
  };

  if (!state) return <div ref={ref} className={panel.cover} />;
  const { area, editing, closeup, value, framing } = state;
  const range = RANGE[framing];
  const at = panelBeside(area, { width: window.innerWidth, height: window.innerHeight }, { width: size.w, height: size.h });
  const set = (v: Partial<CameraValue>) => {
    setNote(null);
    void camera.set(v).catch(fail);
  };
  /** A slider with its box; a `%` value is a share, shown as a whole percent. */
  const row = (field: Field, step: number, unit: '°' | '%', digits = 0) => {
    const { min, max, initial } = range[field]!;
    const shown = (v: number) => (unit === '%' ? Math.round(v * 100) : v);
    const props = { label: t(`camera.${field}`), value: shown(value[field] ?? initial), min: shown(min), max: shown(max), unit };
    const change = (v: number) => set({ [field]: unit === '%' ? v / 100 : v });
    return (
      <DeskRow label={props.label} value={<ValueBox {...props} digits={digits} onCommit={change} onNote={setNote} />}>
        <Slider {...props} step={step} defaultValue={shown(initial)} onChange={change} />
      </DeskRow>
    );
  };
  const coverLabel = coverBarText();
  return (
    <div ref={ref} className={panel.cover} data-theme="dark">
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
            // The cube's faces land at most one turn off −180–180.
            aim={(turn, tilt) => set({ yaw: turn > 180 ? turn - 360 : turn < -180 ? turn + 360 : turn, pitch: clamp(tilt, range.pitch!.min, range.pitch!.max) })}
            spin={(dx, dy) => void camera.drag(dx, dy).catch(fail)}
            spinEnd={() => void camera.endDrag().catch(fail)}
          />
          <div className={styles.presets} role="group" aria-label={t('camera.presets')}>
            {framing === 'full' && (
              <>
                <Btn variant="text" size="sm" disabled={!editing} onClick={() => act('fullBody')}>
                  {t('camera.fullBody')}
                </Btn>
                <Btn variant="text" size="sm" disabled={!closeup} onClick={() => act('closeup')}>
                  {t('camera.closeup')}
                </Btn>
              </>
            )}
            <Btn variant="text" size="sm" disabled={!editing} onClick={() => act('reset')}>
              {t('camera.reset')}
            </Btn>
          </div>
        </div>
        {row('yaw', 0.5, '°', 1)}
        {row('pitch', 0.5, '°', 1)}
        {framing === 'full' ? row('zoom', 5, '%') : (
          <>
            {row('fov', 1, '°')}
            {row('head', 1, '%')}
            <div className={styles.group} role="group" aria-label={t('ring.place')}>
              {row('size', 5, '%')}
              {row('rise', 1, '%')}
              <DeskRow label={coverLabel} value={<Switch size="sm" label={coverLabel} checked={value.cover ?? false} onChange={(cover) => set({ cover })} />} />
            </div>
          </>
        )}
        <NoteLine note={note} />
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
