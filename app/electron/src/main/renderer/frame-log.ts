// How smoothly she is drawn on the desktop, as one line in companion.log for every five minutes of it.
import type { A2c } from '../../common/c3.generated.ts';
import type { HostLink } from './link.ts';

/** She sends `stats` once a second; one of 0 fps, hidden or paused, does not count. */
const SECONDS = 300;

/** The value `share` of the way up; `none` without any. */
function level(values: (number | null)[], share: number): string {
  const known = values.filter((v) => v !== null).sort((a, b) => a - b);
  return known.length === 0 ? 'none' : known[Math.floor((known.length - 1) * share)]!.toFixed(1);
}

/** `fps` is of the median second over the target, `frame_ms` its time for a frame; `p95` is the 95th percentile of the seconds'
 *  own; `her_px` is her body's box in screen pixels, of which `scale` percent are drawn. */
export function logFrames(link: Pick<HostLink, 'on' | 'currentCharacter' | 'lastPipeline' | 'avatarBodyBox'>, quality: () => string,
  log: (line: string) => void): void {
  let seconds: A2c['stats'][] = [], character: string | null = null, density = 1;
  link.on((e) => {
    if (e.kind !== 'message') return;
    if (e.message.type === 'window_frame') density = e.message.scale;
    if (e.message.type !== 'stats' || e.message.fps === 0) return;
    if (link.currentCharacter !== character) {
      character = link.currentCharacter;
      seconds = [];
    }
    if (seconds.push(e.message) < SECONDS) return;
    const box = link.avatarBodyBox, pipeline = link.lastPipeline;
    log(`frames character=${character} quality=${quality()} scale=${pipeline?.render.scale}`
      + ` her_px=${box ? `${Math.round(box.w * density)}x${Math.round(box.h * density)}` : 'none'}`
      + ` fps=${Number(level(seconds.map((s) => s.fps), 0.5))}/${pipeline?.fps.target}`
      + ` frame_ms=${level(seconds.map((s) => 1000 / s.fps), 0.5)} p95=${level(seconds.map((s) => s.frame_ms_p95), 0.95)}`
      + ` gpu_ms=${level(seconds.map((s) => s.gpu_ms), 0.5)}`);
    seconds = [];
  });
}
