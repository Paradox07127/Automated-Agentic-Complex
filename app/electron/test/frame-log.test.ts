import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { A2cMessage } from '../src/common/c3.generated.ts';
import { logFrames } from '../src/main/renderer/frame-log.ts';
import type { LinkEvent } from '../src/main/renderer/link.ts';

test('five minutes of her on the desktop make one line; hidden she adds none, and another character, quality or start of hers starts over, a step of the automatic scale does not', () => {
  const lines: string[] = [];
  let listener!: (e: LinkEvent) => void;
  const link = { on: (l: typeof listener) => { listener = l; return () => {}; }, currentCharacter: 'aster',
    avatarBodyBox: { x: 10, y: 20, w: 200.4, h: 600 }, lastPipeline: { fps: { target: 60 }, render: { scale: 85 } } };
  const settings = { render_quality: 'low', render_scale: 1 };
  logFrames(link as never, () => settings, (line) => lines.push(line));
  const message = (m: Record<string, unknown>) => listener({ kind: 'message', message: { v: 1, ...m } as A2cMessage });
  const drawn = (seconds: number, fps: number, p95: number, gpu: number | null) => {
    for (let i = 0; i < seconds; i++) message({ type: 'stats', fps, frame_ms_p95: p95, gpu_ms: gpu, gpu_load: null });
  };
  message({ type: 'window_frame', frame: { x: 0, y: 0, w: 1440, h: 900 }, scale: 2, window_number: 1 });
  drawn(40, 30, 50, null);
  link.currentCharacter = 'birch';
  drawn(250, 30, 50, null);
  settings.render_quality = 'high';
  drawn(250, 30, 50, null);
  listener({ kind: 'lost', reason: 'exited' });
  drawn(100, 50, 21, 4);
  link.lastPipeline.render.scale = 100;
  drawn(100, 50, 21, 4);
  link.lastPipeline.render.scale = 85;
  message({ type: 'stats', fps: 0, frame_ms_p95: null, gpu_ms: null, gpu_load: null });
  drawn(80, 40, 30, 5.26);
  drawn(19, 20, 90, null);
  assert.deepEqual(lines, []);
  drawn(1, 20, 90, null);
  assert.deepEqual(lines, ['frames character=birch quality=high scale=85 her_px=401x1200 fps=50/60 frame_ms=20.0 p95=90.0 gpu_ms=4.0']);
  drawn(150, 30, 17, 3);
  drawn(150, 60, 17, 3);
  assert.match(lines[1]!, / fps=30\/60 frame_ms=33\.3 /);
});
