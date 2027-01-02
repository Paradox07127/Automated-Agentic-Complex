// What the downloads window lists (src/common/downloads.ts), and where and when it stands (src/main/downloads-overlay.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOWNLOAD_ID, type DownloadItem } from '../../../protocol/ui-bridge/desktop.mts';
import type { WireComponentJob } from '../../../protocol/ui-bridge/components.mts';
import type { UpdateOffer } from '../../../protocol/ui-bridge/shell.mts';
import { componentOf, Downloads } from '../src/common/downloads.ts';
import { DownloadsOverlayWindow } from '../src/main/downloads-overlay.ts';
import { fakeWindow } from './fake-window.ts';

function listing() {
  let items: DownloadItem[] = [];
  const downloads = new Downloads((listed) => { items = listed; });
  return { downloads, shown: () => items.map((i) => `${i.id} ${i.state}`), items: () => items };
}
const job = (id: string, state: WireComponentJob['state'], reason: string | null = null) => ({ [id]: { id, version: '1', state, fraction: 0.4, bytes: 100, reason } });
const voice = (id: string, state: string | null, reason: string | null = null) => JSON.stringify({ id, job: state && { state, fraction: 0.5, bytes_total: 200, reason } });

test('a download is listed until it has come, been canceled or failed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { downloads: d, shown, items } = listing();
  d.installs({ ...job('service.mocap', 'downloading'), ...job('voice.gsv', 'downloading') });
  d.update({ version: '2.0', state: 'downloading', fraction: 0.1, bytes: 300 });
  d.voice(voice('voice.breeze', 'downloading'));
  assert.deepEqual(shown(), ['service.mocap downloading', 'voice.gsv downloading', 'app-update downloading', 'voice.breeze downloading']);
  d.installed(['voice.gsv']);
  d.installs(job('voice.gsv', 'installing'));
  d.update({ version: '2.0', state: 'ready', fraction: 1, bytes: 300 });
  d.voice(voice('voice.breeze', 'failed', 'disk_space'));
  assert.deepEqual(shown(), ['voice.gsv done', 'app-update ready', 'voice.breeze failed'], 'the canceled one is gone; one in place does not install again while agentd restarts');
  assert.equal(items()[2]!.reason, 'disk_space');
  t.mock.timers.tick(6000);
  assert.deepEqual(shown(), ['app-update ready', 'voice.breeze failed'], 'what asks for the user stays');
  d.installs(job('voice.gsv', 'installing'));
  assert.deepEqual(shown(), ['app-update ready', 'voice.breeze failed'], 'nor does the one in place come back once its row is gone');
  d.close();
  assert.deepEqual(shown(), []);
  d.installs({});
  d.installs(job('voice.gsv', 'downloading'));
  d.installs(job('voice.gsv', 'installing'));
  assert.deepEqual(shown(), ['voice.gsv installing'], 'installed once more');
});

test('an install that is done in the first answer has not failed', () => {
  const { downloads: d, shown } = listing();
  d.installs(job('service.mocap', 'downloading'));
  d.installs(job('service.mocap', 'done'));
  d.installed(['service.mocap']);
  assert.deepEqual(shown(), ['service.mocap done']);
});

test('the Breeze engine and its voice model, which agentd names alike, have a row each', () => {
  const { downloads: d, shown, items } = listing();
  d.installs(job('voice.breeze', 'downloading'));
  d.voice(voice('voice.breeze', 'verifying'));
  assert.deepEqual(items().map((i) => [i.of, i.state]), [['component', 'downloading'], ['voice', 'verifying']]);
  const [engine, model] = items().map((i) => i.id);
  assert.notEqual(engine, model);
  assert.equal(componentOf(engine!), 'voice.breeze');
  d.installs({});
  assert.deepEqual(shown(), ['voice.breeze verifying'], 'the canceled engine is gone');
  d.voice(voice('voice.breeze', 'done'));
  assert.deepEqual(shown(), ['voice.breeze done']);
});

test('an update that a newer one took the place of is no longer listed, nor as failed', () => {
  const { downloads: d, shown } = listing(), at = (version: string, state: UpdateOffer['state']) => ({ version, state, fraction: 0, bytes: 300 });
  for (const before of ['downloading', 'ready'] as const) {
    d.update(at('2.0', 'downloading'));
    d.update(at('2.0', before));
    d.update(at('2.1', 'found'));
    assert.deepEqual(shown(), [], before);
  }
  d.update(at('2.1', 'downloading'));
  d.update(at('2.1', 'found'));
  assert.deepEqual(shown(), ['app-update failed']);
});

test('the speech models that download are read once the feed is there; an event that comes meanwhile is newer', async () => {
  const { downloads: d, shown } = listing();
  const wire = (state: string) => ({ state, fraction: 0.5, bytes_total: 200, reason: null });
  let models: object | null = wire('downloading'), base = wire('absent'), rec = wire('absent'), meanwhile = () => {};
  const read = () => d.readVoice(async (path) => {
    const body = path === '/voice/models' ? { models: [], job: models } : path === '/recognizer/model' ? rec : base;
    meanwhile();
    return { status: 200, body };
  });
  await read();
  assert.deepEqual(shown(), ['voice.breeze downloading']);
  models = null;
  base = wire('verifying');
  rec = wire('downloading');
  await read();
  assert.deepEqual(shown(), ['voice.base verifying', 'voice.recognizer downloading'], 'its end was lost');
  meanwhile = () => { d.voice(voice('voice.base', 'done')); d.voice(voice('voice.recognizer', 'done')); };
  await read();
  assert.deepEqual(shown(), ['voice.base done', 'voice.recognizer done']);
});

test('the window put away stays away while the download goes on, and tells only of its failure', () => {
  const { downloads: d, shown } = listing();
  d.speech({ kind: 'downloading', fraction: 0, receivedMB: 0, totalMB: 239 });
  d.installs(job('service.mocap', 'downloading'));
  d.close();
  d.speech({ kind: 'downloading', fraction: 0.5, receivedMB: 120, totalMB: 239 });
  assert.equal(d.running, 2, 'her status column still counts them');
  d.speech({ kind: 'downloaded' });
  assert.deepEqual([shown(), d.running], [[], 1]);
  d.installs(job('service.mocap', 'failed', 'sha256'));
  assert.deepEqual(shown(), ['service.mocap failed']);
  d.installs(job('service.mocap', 'downloading'));
  assert.deepEqual(shown(), ['service.mocap downloading'], 'a new try');
});

test('what never began to download is not listed: no network at the start, an update only offered', () => {
  const { downloads: d, shown } = listing();
  d.installs({ 'voice.gsv': { state: 'failed', reason: 'fetch', at: null, url_set: true } });
  d.update({ version: '2.0', state: 'found', fraction: 0, bytes: 300 });
  d.update({ version: '2.0', state: 'ready', fraction: 1, bytes: 300 });
  assert.deepEqual(shown(), []);
});

test('the window stands in the bottom right corner over the Dock and makes way for a full-screen app', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let ops: Parameters<ConstructorParameters<typeof DownloadsOverlayWindow>[0]['register']>[2] = new Map();
  const made: string[][] = [], asked: string[] = [], kept = { quiet: false };
  const overlay = new DownloadsOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/downloads', cursor: () => ({ x: 0, y: 0 }),
    makeWindow: () => { const w = fakeWindow(70 + made.length); made.push(w.calls); return w.win; },
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b,
    screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } }],
    register: (_c, _p, own) => { ops = own; }, unregister: () => {}, baseOps: new Map(),
    quiet: () => kept.quiet, cancel: async (id) => { asked.push(id); }, close: () => {}, openMain: () => {},
  });
  const item: DownloadItem = { id: DOWNLOAD_ID.app, of: 'app', state: 'downloading', fraction: 0, bytes: 1, version: '2', reason: null, why: null };
  try {
    kept.quiet = true;
    overlay.list([item]);
    assert.equal(made.length, 0);
    kept.quiet = false;
    t.mock.timers.tick(1000);
    assert.ok(made[0]!.includes('bounds 1080,410 360x420'));
    void ops.get('window.setInteractiveRegions')!([[{ x: 32, y: 304, width: 312, height: 100 }]], null as never);
    assert.deepEqual(overlay.occupied(), [{ x: 1112, y: 86, w: 312, h: 100 }], 'her panels keep off its card');
    kept.quiet = true;
    t.mock.timers.tick(1000);
    assert.deepEqual([overlay.open, overlay.occupied()], [false, []]);
    kept.quiet = false;
    t.mock.timers.tick(1000);
    assert.deepEqual([overlay.open, made.length], [true, 2]);
    overlay.list([]);
    t.mock.timers.tick(5000);
    assert.deepEqual([overlay.open, made.length], [false, 2]);
  } finally {
    overlay.stop();
  }
});
