import { useCallback, useEffect, useRef, useState } from 'react';
import { toBuffer } from '../../domain/pcm';

/** One clip at a time through Web Audio, at `gain`; `at` is the playing clip's id and how far it is. */
export function usePcmPlayer() {
  const ctx = useRef<AudioContext | null>(null);
  const now = useRef<{ src: AudioBufferSourceNode; frame: number } | null>(null);
  // A play that resolves after unmount must not open a new AudioContext.
  const closed = useRef(false);
  const [at, setAt] = useState<{ id: string; progress: number } | null>(null);
  const stop = useCallback(() => {
    const n = now.current;
    if (!n) return;
    now.current = null;
    cancelAnimationFrame(n.frame);
    n.src.onended = null;
    n.src.stop();
    setAt(null);
  }, []);
  const play = useCallback(
    (id: string, pcm: string, rate: number, gain = 1) => {
      if (closed.current) return;
      stop();
      const audio = (ctx.current ??= new AudioContext());
      if (audio.state === 'suspended') void audio.resume();
      const src = audio.createBufferSource();
      const buf = toBuffer(audio, pcm, rate);
      src.buffer = buf;
      const amp = audio.createGain();
      amp.gain.value = gain;
      src.connect(amp);
      amp.connect(audio.destination);
      const mine = { src, frame: 0 };
      const t0 = audio.currentTime;
      const tick = () => {
        if (now.current !== mine) return;
        setAt({ id, progress: Math.min(1, (audio.currentTime - t0) / buf.duration) });
        mine.frame = requestAnimationFrame(tick);
      };
      src.onended = () => {
        if (now.current !== mine) return;
        cancelAnimationFrame(mine.frame);
        now.current = null;
        setAt(null);
      };
      now.current = mine;
      src.start();
      setAt({ id, progress: 0 });
      mine.frame = requestAnimationFrame(tick);
    },
    [stop],
  );
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      stop();
      void ctx.current?.close();
      ctx.current = null;
    };
  }, [stop]);
  return { at, play, stop };
}
