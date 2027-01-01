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
 *  own; `her_px` is her body's box in screen pixels, of which `scale` percent are drawn in the median second. */
export function logFrames(link: Pick<HostLink, 'on' | 'currentCharacter' | 'lastPipeline' | 'avatarBodyBox'>, settings: () => Record<string, unknown>,
  log: (line: string) => void): void {
  let seconds: (A2c['stats'] & { scale: number | null })[] = [], drawnAs = '', density = 1;
  link.on((e) => {
    if (e.kind === 'lost') seconds = [];
    if (e.kind !== 'message') return;
    if (e.message.type === 'window_frame') density = e.message.scale;
    if (e.message.type !== 'stats' || e.message.fps === 0) return;
    const box = link.avatarBodyBox, pipeline = link.lastPipeline;
    const { render_quality, render_scale } = settings(), who = `character=${link.currentCharacter} quality=${render_quality}`;
    // Not the scale she is drawn at: auto_scale steps that by itself in the slow minutes this line is for.
    const now = `${who} ${render_scale}`;
    if (now !== drawnAs) {
      drawnAs = now;
      seconds = [];
    }
    if (seconds.push({ ...e.message, scale: pipeline?.render.scale ?? null }) < SECONDS) return;
    const fps = Number(level(seconds.map((s) => s.fps), 0.5));
    log(`frames ${who} scale=${Number(level(seconds.map((s) => s.scale), 0.5))}`
      + ` her_px=${box ? `${Math.round(box.w * density)}x${Math.round(box.h * density)}` : 'none'}`
      + ` fps=${fps}/${pipeline?.fps.target}`
      + ` frame_ms=${(1000 / fps).toFixed(1)} p95=${level(seconds.map((s) => s.frame_ms_p95), 0.95)}`
      + ` gpu_ms=${level(seconds.map((s) => s.gpu_ms), 0.5)}`);
    seconds = [];
  });
}
