// Electron main for media-page-pixels.test.ts: the shell's real media page on a display track that shows a drawn desktop. Its window
// never shows and the app takes no Dock icon. It writes which changes gave a new picture, how large they are and how long a picture takes to the last argument and quits.
import { writeFileSync } from 'node:fs';
import { app, protocol, type BrowserWindow } from 'electron';
import { SCHEME } from '../src/common/ui.ts';
import { ScreenReader } from '../src/main/stream/media.ts';

const STEPS = ['tick', 'stop', 'row', 'still', 'letter', 'gone', 'caret', 'blink', 'down', 'stays', 'erased', 'bar', 'ring', 'menu'] as const;
/** The steps whose size is asked for: the page does not watch for them. */
const SIZED: readonly string[] = ['bar', 'ring', 'menu'];
/** The squares that each step changed (`changed` in capture.ts), null without a new picture; the steps the page told of by itself; and
 *  the milliseconds of the fastest of three pictures while the page has no idle moment. */
export interface Given { squares: Record<typeof STEPS[number], number | null>; told: typeof STEPS[number][]; busy: number }

const [preload, data, out] = process.argv.slice(-3);
for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, (e) => { console.error(e); app.exit(1); });
app.setPath('userData', data!);
app.dock?.hide();
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

/** In the preload's own world: `getUserMedia` gives a track of this canvas, sent ten times a second, and `change` draws a step on it. */
const DESKTOP = `{
  const c = new OffscreenCanvas(1280, 800).getContext('2d', { willReadFrequently: true });
  const track = new MediaStreamTrackGenerator({ kind: 'video' }), writer = track.writable.getWriter();
  const steps = {
    start() { c.fillStyle = '#fff'; c.fillRect(0, 0, 1280, 800); c.fillStyle = '#222'; c.font = '13px sans-serif';
      for (let y = 60; y < 800; y += 20) c.fillText('Send the report to everyone before noon', 220, y); c.strokeRect(700.5, 300.5, 13, 13); },
    tick() { c.lineWidth = 1.6; c.beginPath(); c.moveTo(703, 308); c.lineTo(706, 311); c.lineTo(711, 304); c.stroke(); },
    // A full stop, across the corners of four blocks of 4 by 4 pixels.
    stop() { c.fillRect(483, 419, 2, 2); },
    row() { c.globalCompositeOperation = 'multiply'; c.fillStyle = '#f2f2f2'; c.fillRect(210, 506, 300, 20); c.globalCompositeOperation = 'source-over'; },
    still() {},
    // As thin and as high as a text caret.
    letter() { c.fillStyle = '#000'; c.font = '20px sans-serif'; c.fillText('l', 900, 300); },
    gone() { c.fillStyle = '#fff'; c.fillRect(890, 280, 20, 30); },
    caret() { c.fillStyle = '#000'; c.fillRect(480, 409, 2, 16); },
    blink() { c.fillStyle = '#fff'; c.fillRect(480, 409, 2, 16); },
    down() { c.fillStyle = '#000'; c.fillRect(480, 429, 2, 16); },
    stays() { c.fillStyle = '#000'; c.font = '20px sans-serif'; c.fillText('l', 900, 360); },
    erased() { c.fillStyle = '#fff'; c.fillRect(890, 340, 20, 30); },
    // Across the whole page, as a browser shows that one loads.
    bar() { c.fillStyle = '#0a84ff'; c.fillRect(0, 40, 1280, 3); },
    ring() { c.strokeStyle = '#0a84ff'; c.lineWidth = 6; c.beginPath(); c.arc(1000, 600, 21, 0, 5); c.stroke(); },
    menu() { c.save(); c.shadowColor = 'rgba(0, 0, 0, .3)'; c.shadowBlur = 20; c.fillStyle = '#fff'; c.fillRect(900, 100, 160, 84); c.restore();
      c.fillStyle = '#222'; c.font = '13px sans-serif'; for (const y of [122, 146, 170]) c.fillText('Save as', 916, y); },
  };
  // Brightness, then colour, of which there is none. A frame made from the canvas itself is never sent in a Windows session without a desktop.
  const i420 = new Uint8Array(1280 * 800 * 1.5).fill(128);
  globalThis.change = step => {
    steps[step]();
    const { data } = c.getImageData(0, 0, 1280, 800);
    for (let i = 0; i < 1280 * 800; i++) i420[i] = 16 + data[i * 4] * 219 / 255;
  };
  let at = 0;
  navigator.mediaDevices.getUserMedia = async () => {
    change('start');
    setInterval(() => void writer.write(new VideoFrame(i420, { format: 'I420', codedWidth: 1280, codedHeight: 800, timestamp: at += 100000 })), 100);
    return new MediaStream([track]);
  };
}
null`;
const PRELOAD_WORLD = 999;

void app.whenReady().then(async () => {
  const reader = new ScreenReader(preload!), tile = { id: 'screen:1', bounds: { x: 0, y: 0, width: 1280, height: 800 }, points: 1280 };
  await reader.sources([], 10, null, null);
  const page = (reader as unknown as { win: BrowserWindow }).win.webContents;
  const run = (code: string) => page.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD, [{ code }]);
  await run(DESKTOP);
  await reader.sources([tile.id], 10, 1, null);
  const read = (force: boolean, watch = true) => reader.read({ tiles: [tile], crop: null, masks: [], shown: [], side: 2576, patches: 4784, generation: 1, purpose: 'desktop', force, watch });
  const squares: Partial<Given['squares']> = {}, told: Given['told'] = [];
  let before = (await read(true))!.data;
  for (const step of STEPS) {
    if (SIZED.includes(step)) await read(true, false);
    // The letter has stood still for longer than a caret does.
    if (step === 'erased') await new Promise(resolve => setTimeout(resolve, 2000));
    reader.changed = () => told.push(step);
    await run(`change('${step}')`);
    // Longer than a frame takes to be sent and to show on the page's <video>; the letter stays away longer than a caret does.
    await new Promise(resolve => setTimeout(resolve, step === 'gone' ? 2000 : 300));
    squares[step] = (await read(false))?.changed ?? null;
    const now = (await read(true))!.data;
    if (now === before && step !== 'still') throw new Error(step + ' did not reach the page');
    before = now;
  }
  await run('{ const { port1, port2 } = new MessageChannel(); port1.onmessage = () => port2.postMessage(0); port2.postMessage(0); } null');
  let busy = Infinity;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    await read(true);
    busy = Math.min(busy, performance.now() - start);
  }
  writeFileSync(out!, JSON.stringify({ squares, told, busy }));
  app.exit(0);
});
