import { useCallback, useEffect, useRef, useState } from 'react';
import { toBuffer } from '../../domain/pcm';

/** One clip at a time: `at` is the playing clip's id; its progress, 0 to 1, goes to `--p` on `bar`, so a frame draws nothing else. */
export function usePcmPlayer() {
  const ctx = useRef<AudioContext | null>(null);
  const now = useRef<{ src: AudioBufferSourceNode; frame: number } | null>(null);
  // A play that resolves after unmount must not open a new AudioContext.
  const closed = useRef(false);
  const [at, setAt] = useState<string | null>(null);
  const bar = useRef<HTMLElement>(null);
  const halt = useCallback(() => {
    const n = now.current;
    if (!n) return;
    now.current = null;
    cancelAnimationFrame(n.frame);
    n.src.onended = null;
    n.src.stop();
    setAt(null);
  }, []);
  // A suspended context leaves the audio thread idle between clips.
  const stop = useCallback(() => {
    halt();
    void ctx.current?.suspend();
  }, [halt]);
  const play = useCallback(
    (id: string, pcm: string, rate: number, gain = 1) => {
      if (closed.current) return;
      halt();
      const audio = (ctx.current ??= new AudioContext());
      // A stop's suspend may still be pending while the state reads running: the resume queues after it.
      void audio.resume();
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
        bar.current?.style.setProperty('--p', String(Math.min(1, (audio.currentTime - t0) / buf.duration)));
        mine.frame = requestAnimationFrame(tick);
      };
      src.onended = () => {
        if (now.current !== mine) return;
        cancelAnimationFrame(mine.frame);
        now.current = null;
        setAt(null);
        void audio.suspend();
      };
      now.current = mine;
      src.start();
      setAt(id);
      mine.frame = requestAnimationFrame(tick);
    },
    [halt],
  );
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      halt();
      void ctx.current?.close();
      ctx.current = null;
    };
  }, [halt]);
  return { at, bar, play, stop };
}
