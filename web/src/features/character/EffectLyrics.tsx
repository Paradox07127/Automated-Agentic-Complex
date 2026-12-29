import { useEffect, useRef, useState } from 'react';
import JASSUB from 'jassub';
import plain from '../../assets/fonts/harmonyos-sans/HarmonyOS_Sans_SC.ttf';
import styles from './EffectLyrics.module.css';
import { type LyricsClock, useLyricsClock } from './Lyrics';

/** The family name of `plain`. */
const OWN = 'harmonyos sans sc';

/** The pictures a second: a fast display would have it draw several times as many. */
const FPS = 60;

const bytes = async (address: string) => {
  const answer = await fetch(address);
  if (!answer.ok) throw new Error(`${address}: ${answer.status}`);
  return new Uint8Array(await answer.arrayBuffer());
};

/** A font that is not there: another one stands in for it. */
const unread = (e: unknown) => (console.error('effect lyrics', e), null);

/** The shape of the picture a script is made for; null where it does not say, which fits any. */
const shapeOf = (script: string) => {
  const [w, h] = ['X', 'Y'].map((side) => Number(new RegExp(`^\\s*PlayRes${side}:\\s*(\\d+)`, 'im').exec(script)?.[1] ?? 0));
  return w && h ? w / h : null;
};

interface Drawn { by: JASSUB; canvas: HTMLCanvasElement }

/** The effect lyrics of a dance as the ASS file `script` has them, in the largest box of its shape within the box around it; clicks pass. The app's own
 *  font stands in for those of `fonts` that nobody has. */
export default function EffectLyrics({ script, fonts, ...clock }: LyricsClock & { script: string; fonts: string[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  const files = [script, ...fonts].map((name) => `/dance-lyrics/${name}`).join('\n');
  useEffect(() => {
    const canvas = document.createElement('canvas');
    let by: JASSUB | undefined, gone = false;
    const make = async () => {
      // It does not draw again once a font has come, so they are all there first.
      const [words, ...faces] = await Promise.all([...files.split('\n'), plain].map((file, i) => (i === 0 ? bytes(file) : bytes(file).catch(unread))));
      if (gone) return;
      const text = new TextDecoder().decode(words!), shape = shapeOf(text);
      if (shape) Object.assign(canvas.style, { aspectRatio: shape, width: `min(100cqw, ${shape} * 100cqh)`, height: 'auto' });
      box.current!.append(canvas);
      by = new JASSUB({ canvas, subContent: text, fonts: faces.filter((face) => face !== null), availableFonts: {}, defaultFont: OWN, queryFonts: false });
      await by.ready;
      if (!gone) setDrawn({ by, canvas });
    };
    const end = () => {
      gone = true;
      setDrawn(null);
      canvas.remove();
      // It rejects as `ready` did, which make() has told.
      void by?.destroy().catch(() => {});
    };
    make().catch((e: unknown) => {
      console.error('effect lyrics', e);
      end();
    });
    return end;
  }, [files]);
  useLyricsClock(clock, (t) => {
    if (drawn === null) return Infinity;
    const { by, canvas } = drawn;
    void by.manualRender({ mediaTime: t, width: canvas.clientWidth, height: canvas.clientHeight, expectedDisplayTime: 0 });
    return clock.rate / FPS;
  }, [drawn]);
  return <div ref={box} className={styles.box} data-effect-lyrics="" hidden={clock.at === null} />;
}
