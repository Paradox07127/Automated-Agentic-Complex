import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow, NativeImage, Rectangle } from 'electron';
import type { OpAnswer } from '../src/common/op-types.ts';
import { PageSession } from '../src/common/page.ts';
import { GrantGuide, settingsWindowFrom } from '../src/main/grant/guide.ts';

const AREA = { x: 0, y: 25, width: 1440, height: 850 };

function guideWith() {
  const calls: string[] = [];
  const win = {
    isDestroyed: () => false,
    webContents: { id: 7, isDestroyed: () => false, send: () => {}, on: () => {},
      startDrag: (item: { file: string }) => calls.push(`drag ${item.file}`) },
    on: () => {},
    loadURL: async () => {},
    setFocusable: () => {},
    setBounds: (b: Rectangle) => calls.push(`bounds ${b.x},${b.y} ${b.width}x${b.height}`),
    getBounds: () => AREA,
    showInactive: () => calls.push('show'),
    setIgnoreMouseEvents: (on: boolean) => calls.push(`ignore ${on}`),
    destroy: () => calls.push('destroy'),
  };
  let grant: OpAnswer<'permissions.guide'> = 'notDetermined';
  let settings: Rectangle | null = { x: 400, y: 100, width: 700, height: 520 };
  let owner = true, reads = 0;
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const icon = { resize: () => icon, toDataURL: () => 'data:icon' } as unknown as NativeImage;
  const guide = new GrantGuide({
    url: 'agentic-complex-ui://app/stack.html#/grant', makeWindow: () => win as unknown as BrowserWindow,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    cursor: () => ({ x: 0, y: 0 }), workArea: (r) => (r.x < 1440 ? AREA : { ...AREA, x: 1440 }),
    settingsWindow: async () => { reads++; return settings && { bounds: settings, front: true }; },
    state: async (kind) => kind === 'accessibility' ? grant : 'notDetermined',
    owner: async () => owner ? ({ path: '/Applications/Agentic Complex.app', name: 'Agentic Complex', icon }) : null,
    drops: true,
  });
  const pushed: Array<Record<string, unknown>> = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  return {
    guide, calls, pushed,
    call: (op: string, ...args: unknown[]) => ops.get(op)!(args, page),
    grant: (s: OpAnswer<'permissions.guide'>) => { grant = s; },
    move: (r: Rectangle | null) => { settings = r; },
    noOwner: () => { owner = false; },
    get reads() { return reads; },
  };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok());
};

test('the card stands under System Settings, follows it, and leaves with granted once the grant reads granted', async (t) => {
  const g = guideWith();
  t.after(() => g.guide.stop());
  const result = g.guide.begin('accessibility', { x: 100, y: 700, width: 96, height: 28 });
  await until(() => g.calls.includes('show'));
  g.call('grant.onState', 1);
  assert.deepEqual(g.pushed.at(-1), { phase: 'wait', kind: 'accessibility', drop: true, app: 'Agentic Complex', icon: 'data:icon',
    anchor: { x: 400, y: 75, width: 700, height: 520 }, from: { x: 100, y: 675, width: 96, height: 28 }, shown: true });
  g.call('grant.drag');
  assert.ok(g.calls.includes('drag /Applications/Agentic Complex.app'));
  g.move({ x: 420, y: 100, width: 700, height: 520 });
  await until(() => (g.pushed.at(-1)?.anchor as Rectangle).x === 420);
  g.grant('granted');
  assert.equal(await result, 'granted');
  assert.deepEqual(g.pushed.slice(-2).map((s) => s.phase), ['granted', 'leave']);
  assert.equal(g.calls.at(-1), 'destroy');
});

test('a guide opened while the one before it says its goodbye stays until its own permission is granted', async (t) => {
  const g = guideWith();
  t.after(() => g.guide.stop());
  const first = g.guide.begin('accessibility', { x: 100, y: 700, width: 96, height: 28 });
  await until(() => g.calls.includes('show'));
  g.call('grant.onState', 1);
  g.grant('granted');
  await until(() => g.pushed.at(-1)?.phase === 'granted');
  let second: string | null = null;
  void g.guide.begin('inputMonitoring', { x: 100, y: 700, width: 96, height: 28 }).then((s) => { second = s; });
  assert.equal(await first, 'granted');
  await until(() => g.guide.open);
  await new Promise((r) => setTimeout(r, 1900));
  assert.deepEqual([g.guide.open, second], [true, null]);
  g.guide.stop();
  await until(() => second === 'notDetermined');
});

test('a guide stopped before System Settings is there opens no window and looks for it no longer', async (t) => {
  const g = guideWith();
  t.after(() => g.guide.stop());
  g.move(null);
  const result = g.guide.begin('accessibility', { x: 100, y: 700, width: 96, height: 28 });
  await until(() => g.reads > 0);
  g.guide.stop();
  g.move({ x: 400, y: 100, width: 700, height: 520 });
  assert.equal(await result, 'notDetermined');
  assert.deepEqual([g.guide.open, g.calls], [false, []]);
  const unknown = guideWith();
  unknown.noOwner();
  unknown.move(null);
  assert.equal(await unknown.guide.begin('accessibility', { x: 100, y: 700, width: 96, height: 28 }), 'notDetermined');
  assert.ok(unknown.reads <= 1, 'with no app to show there is nothing to wait for');
});

test('System Settings moved to the same place on another display takes the card away from the button it came from', async (t) => {
  const g = guideWith();
  t.after(() => g.guide.stop());
  void g.guide.begin('accessibility', { x: 100, y: 700, width: 96, height: 28 });
  await until(() => g.calls.includes('show'));
  g.call('grant.onState', 1);
  g.move({ x: 1840, y: 100, width: 700, height: 520 });
  await until(() => g.calls.some((c) => c.startsWith('bounds 1440')));
  await until(() => g.pushed.at(-1)?.from === null);
});

test("the window poll reads no titles and finds System Settings' front window by its app id", async () => {
  const asked: Array<Record<string, unknown>> = [];
  // The helper's answer without titles: app ids, no title or app name.
  const windows = [
    { window_id: 3, pid: 50, bounds: { x: 0, y: 25, width: 900, height: 700 }, layer: 0, alpha: 1, app_id: 'com.apple.Safari' },
    { window_id: 4, pid: 60, bounds: { x: 400, y: 100, width: 300, height: 120 }, layer: 0, alpha: 1, app_id: 'com.apple.systempreferences' },
    { window_id: 5, pid: 60, bounds: { x: 400, y: 100, width: 700, height: 520 }, layer: 0, alpha: 1, app_id: 'com.apple.systempreferences' },
  ];
  const found = await settingsWindowFrom(async (params) => { asked.push(params); return windows; });
  assert.deepEqual(asked, [{ layer0_only: true, include_titles: false }]);
  assert.deepEqual(found, { bounds: { x: 400, y: 100, width: 700, height: 520 }, front: false });
  assert.deepEqual(await settingsWindowFrom(async () => [windows[2]!]), { bounds: windows[2]!.bounds, front: true });
  assert.equal(await settingsWindowFrom(async () => windows.slice(0, 2)), null);
});
