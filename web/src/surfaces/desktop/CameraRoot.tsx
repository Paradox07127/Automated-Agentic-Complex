import { useRef, useState, type CSSProperties, type MouseEvent, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type CameraAction, type CameraOverlayState, type CameraValue } from '../../bridge';
import type { Standing } from '../../bridge/overlays';
import { ViewCube } from '../../features/character/ViewCube';
import { Btn, Slider, Switch } from '../../ui';
import { DeskRow, NoteLine, useAdjustmentKeys, ValueBox } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useOverlay } from './hooks/useOverlay';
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
type Field = 'yaw' | 'pitch' | 'zoom' | 'distance' | 'fov' | 'head' | 'size' | 'rise';
const RANGE: Record<CameraOverlayState['framing'], Partial<Record<Field, ReturnType<typeof schema>>>> = {
  full: { yaw: schema('render_camera_yaw'), pitch: schema('render_camera_pitch'), zoom: schema('render_camera_zoom') },
  bust: { yaw: schema('bust_camera_yaw'), pitch: schema('bust_camera_pitch'), distance: schema('bust_camera_distance'), fov: schema('bust_camera_fov'), head: schema('bust_head'),
    size: schema('bust_size'), rise: schema('bust_rise') },
};

const PERCENT_MIN = 50;
/** The marked sizes over the 角色大小 slider, in percent; a dragged size this near one lands on it. */
const SIZE_STOPS = [75, 100, 125, 150], SNAP_WITHIN = 3;

/** `stack.html#/camera`: 调整全身 / 调整半身. Native covers her screen with the page and owns the camera, her size and where she
 *  stands; the page draws the receiving area over her (drag turns, wheel and pinch zoom) and one panel beside her. Esc is 取消:
 *  all of it goes back to before this session; Enter is 完成. */
export function CameraRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const camera = getBridge().camera;
  const { ref, box, state, size, note, setNote } = useOverlay<CameraOverlayState>(camera.onState);
  const [guide, setGuide] = useState({ hover: false, focus: false });
  // The last input on the 角色大小 slider was a key or the wheel: they step by 1 % and do not snap.
  const keyed = useRef(false);
  // Where the panel went once it had its size: the area changes under a drag of 角色大小, and a panel that followed it would move
  // the slider away from the pointer.
  const placed = useRef<ReturnType<typeof panelBeside> | null>(null);
  const fail = (e: unknown) => setNote({ kind: 'err', text: t('camera.actionFailed', { reason: reasonText(e) }) });
  const act = (a: CameraAction) => {
    setNote(null);
    void camera.act(a).then(() => {
      if (a === 'reset') setNote({ kind: 'ok', text: t('camera.resetDone') });
      else if (a === 'resetStanding') setNote({ kind: 'ok', text: t('camera.standingReset') });
    }, fail);
  };
  useAdjustmentKeys(() => act('cancel'), () => act('commit'));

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
  const { area, editing, closeup, value, framing, standing } = state;
  const range = RANGE[framing];
  const page = { width: window.innerWidth, height: window.innerHeight };
  const beside = () => panelBeside(area, page, { width: size.w, height: size.h });
  const anchor = placed.current ?? beside();
  if (size.w > 0 && !placed.current) placed.current = anchor;
  const at = note?.kind === 'err' && (anchor.x + size.w > page.width || anchor.y + size.h > page.height) ? beside() : anchor;
  const set = (v: Partial<CameraValue>) => {
    setNote(null);
    void camera.set(v).catch(fail);
  };
  const stand = (v: Partial<Standing>) => {
    setNote(null);
    void camera.stand(v).catch(fail);
  };
  /** A slider with its box; a `%` value is a share, shown as a whole percent. */
  const row = (field: Field, step: number, unit: '°' | '%', digits = 0) => {
    const { min, max, initial } = range[field]!;
    const shown = (v: number) => (unit === '%' ? Math.round(v * 100) : v);
    const props = { label: t(`camera.${field}`), value: shown(value[field] ?? initial), min: shown(min), max: shown(max), unit };
    const change = (v: number) => set({ [field]: unit === '%' ? v / 100 : v });
    return (
      <DeskRow
        label={props.label}
        value={<ValueBox {...props} digits={digits} onCommit={change} onNote={setNote} />}
        below={<Slider {...props} step={step} defaultValue={shown(initial)} onChange={change} />}
      />
    );
  };
  const coverLabel = t('camera.cover');
  /** 全身's 角色大小 and 地面高度; 恢复默认 in the foot is theirs. */
  const standingRows = ({ scale, ground, minGround, maxPercent }: NonNullable<CameraOverlayState['standing']>) => {
    const percent = Math.round(scale * 100), stops = SIZE_STOPS.filter((p) => p <= maxPercent);
    const figure = { label: t('camera.figure'), value: percent, min: PERCENT_MIN, max: maxPercent, unit: '%' };
    // In page points above the page's bottom; native stops her line at a third of the page too.
    const line = { label: t('camera.ground'), value: ground, min: Math.ceil(minGround), max: Math.floor(page.height / 3), unit: 'px' };
    const scaleTo = (p: number) => stand({ scale: p / 100 });
    const groundTo = (px: number) => stand({ ground: px });
    return (
      <div className={styles.group} role="group" aria-label={t('ring.place')}>
        <DeskRow
          label={figure.label}
          value={<ValueBox {...figure} onCommit={scaleTo} onNote={setNote} />}
          below={
            <div className={styles.scale} onKeyDownCapture={() => (keyed.current = true)} onWheelCapture={() => (keyed.current = true)} onPointerDownCapture={() => (keyed.current = false)}>
              <span className={styles.marks} data-marks aria-hidden="true">
                {stops.map((p) => (
                  <i key={p} data-on={p === percent || undefined} style={{ '--at': (p - PERCENT_MIN) / (maxPercent - PERCENT_MIN) } as CSSProperties}>
                    {p}
                  </i>
                ))}
              </span>
              <Slider {...figure} onChange={(p) => scaleTo((!keyed.current && stops.find((s) => Math.abs(s - p) <= SNAP_WITHIN)) || p)} />
            </div>
          }
        />
        <DeskRow
          label={line.label}
          value={<ValueBox {...line} onCommit={groundTo} onNote={setNote} />}
          below={<Slider {...line} onChange={groundTo} />}
          role="group"
          aria-label={line.label}
          aria-description={t('camera.groundHint')}
          onPointerEnter={() => setGuide((g) => ({ ...g, hover: true }))}
          onPointerLeave={() => setGuide((g) => ({ ...g, hover: false }))}
          onFocus={() => setGuide((g) => ({ ...g, focus: true }))}
          onBlur={() => setGuide((g) => ({ ...g, focus: false }))}
        />
      </div>
    );
  };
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
      {standing && (guide.hover || guide.focus) && <i className={styles.ground} data-line="ground" aria-hidden="true" style={{ top: page.height - standing.ground }} />}
      <section ref={box} className={`${panel.panel} ${styles.panel}`} data-region data-side={at.side} aria-label={t(framing === 'full' ? 'ring.adjustFull' : 'ring.adjustBust')} style={{ left: at.x, top: at.y }}>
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
            {row('distance', 5, '%')}
            {row('fov', 1, '°')}
            {row('head', 1, '%')}
            <div className={styles.group} role="group" aria-label={t('ring.place')}>
              {row('size', 5, '%')}
              {row('rise', 1, '%')}
              <DeskRow label={coverLabel} value={<Switch size="sm" label={coverLabel} checked={value.cover ?? false} onChange={(cover) => set({ cover })} />} />
            </div>
          </>
        )}
        {standing && standingRows(standing)}
        <NoteLine note={note} />
        <div className={panel.foot}>
          <Btn size="sm" variant="secondary" onClick={() => act('cancel')}>
            {t('common:actions.cancel')}
          </Btn>
          {standing && (
            <Btn size="sm" variant="secondary" disabled={!editing} onClick={() => act('resetStanding')}>
              {t('common:actions.resetToDefault')}
            </Btn>
          )}
          <Btn size="sm" variant="primary" disabled={!editing} onClick={() => act('commit')}>
            {t('common:actions.finish')}
          </Btn>
        </div>
      </section>
    </div>
  );
}
