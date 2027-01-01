import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { WaterState } from '../../bridge/overlays';
import { IconBtn } from '../../ui';
import { useRegions } from './hooks/useRegions';
import type { Aim } from './water/hover';
import { WaterScene } from './water/scene';
import { WaterSound } from './water/sound';
import panel from './DeskPanel.module.css';
import styles from './WaterRoot.module.css';

/** `stack.html#/water`: 射流无人机. The game's spray drone keeps beside the pointer and sprays where it aims while the left button is down. Native
 *  covers her screen with the page while it is open; Esc, the right button, 收起 and the wheel's 射流无人机 put the drone away. */
export function WaterRoot() {
  const { t } = useTranslation('surfaces');
  const water = getBridge().water;
  const root = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null), mark = useRef<HTMLImageElement>(null);
  const scene = useRef<WaterScene | null>(null), sound = useRef<WaterSound | null>(null);
  const [state, setState] = useState<WaterState | null>(null);
  /** Where the pointer was last; null until it first moves over the page. */
  const aim = useRef<Aim | null>(null);
  /** The left button is down, also while the drone still loads. */
  const pressed = useRef(false);
  /** The shell's word, for the last place it took; while it still takes one, the word may be about that already. */
  const landing = useRef(false), taken = useRef<Aim | null>(null), taking = useRef(0);
  const [leaving, setLeaving] = useState(false);
  useRegions(root);
  const answer = () => scene.current?.answered(taken.current, landing.current);
  useEffect(() => water.onState((s) => {
    landing.current = s.landing;
    if (taking.current === 0) answer();
    setState(s);
  }), [water]);

  const ready = state !== null;
  useEffect(() => {
    if (!state) return;
    const { her } = state;
    let live = true;
    const sounds = sound.current = new WaterSound();
    let told = '';
    // The jet needs a moment to get there: she is told of it when it does.
    const reaching = (at: Aim | null, from: 'left' | 'right') => {
      const next = at && { ...at, from }, key = JSON.stringify(next);
      if (key === told) return;
      told = key;
      taking.current++;
      void water.spray(next).then(() => {
        taken.current = at;
        answer();
      }, (e: unknown) => {
        console.warn('the water was not told', e);
        if (told === key) told = '';
      }).finally(() => taking.current--);
    };
    const failed = (e: unknown) => {
      console.error('the water cannot be drawn', e);
      if (live) void water.close();
    };
    void WaterScene.open(canvas.current!, aim.current ?? { x: her.x + her.width / 2, y: her.y + her.height * 0.3 }, her.height, reaching, () => failed('its graphics were lost')).then((opened) => {
      if (!live) return opened.stop();
      scene.current = opened;
      if (aim.current) opened.aim = aim.current;
      sounds.play('enter');
      press(pressed.current);
    }, failed);
    return () => {
      live = false;
      scene.current?.stop();
      scene.current = null;
      if (told) reaching(null, 'left');
      sounds.stop();
    };
  }, [ready]);

  useEffect(() => {
    if (state && scene.current) sound.current?.landing(state.landing);
  }, [state?.landing]);

  const press = (on: boolean) => {
    pressed.current = on;
    if (leaving || !scene.current) return;
    scene.current.pressing = on;
    sound.current?.spraying(on);
  };
  const leave = () => {
    if (leaving) return;
    press(false);
    setLeaving(true);
    sound.current?.play('leave');
    void (scene.current?.leave() ?? Promise.resolve()).then(() => water.close());
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      leave();
    };
    const off = () => press(false);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', off);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', off);
    };
  });

  const move = (e: { clientX: number; clientY: number; buttons: number }) => {
    // Let go while another button is down, the left one comes as a move.
    if (!(e.buttons & 1)) press(false);
    const at = aim.current = { x: e.clientX, y: e.clientY };
    if (scene.current) scene.current.aim = at;
    if (!mark.current) return;
    mark.current.style.transform = `translate(${at.x}px, ${at.y}px)`;
    mark.current.style.visibility = 'visible';
  };
  return (
    <div ref={root} className={panel.cover} data-theme="dark"
      onContextMenu={(e) => {
        e.preventDefault();
        leave();
      }}>
      <canvas ref={canvas} className={styles.canvas} aria-hidden="true" />
      {state && (
        <div className={styles.field} data-region={leaving ? undefined : true} role="application" aria-label={t('water.area')}
          onPointerMove={move} onPointerEnter={move}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            move(e);
            press(true);
          }}
          onPointerLeave={() => {
            if (mark.current) mark.current.style.visibility = 'hidden';
          }}
          onPointerUp={() => press(false)} onLostPointerCapture={() => press(false)} />
      )}
      {!leaving && <img ref={mark} className={styles.mark} src="/game-ui/water/aim.png" alt="" draggable={false} />}
      {state && !leaving && (
        <section className={styles.bar} data-region aria-label={t('water.area')}>
          <IconBtn icon="close" label={t('water.close')} onClick={leave} />
        </section>
      )}
    </div>
  );
}
