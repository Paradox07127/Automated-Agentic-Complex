// 拖进系统设置 (src/main/grant/guide.ts) over a fake BrowserWindow, a fake System Settings window and a fake grant.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow, NativeImage, Rectangle } from 'electron';
import { PageSession } from '../src/common/page.ts';
import { GrantGuide, settingsWindowFrom } from '../src/main/grant/guide.ts';

const AREA = { x: 0, y: 25, width: 1440, height: 850 };

function guideWith(o: { settings?: Rectangle | null; owner?: boolean; drops?: boolean } = {}) {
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
  let grant = 'notDetermined';
  let settings = o.settings === undefined ? { x: 400, y: 100, width: 700, height: 520 } : o.settings;
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const icon = { resize: () => icon, toDataURL: () => 'data:icon' } as unknown as NativeImage;
  const guide = new GrantGuide({
    url: 'agentic-complex-ui://app/stack.html#/grant', makeWindow: () => win as unknown as BrowserWindow,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    cursor: () => ({ x: 0, y: 0 }), workArea: () => AREA,
    settingsWindow: async () => settings && { bounds: settings, front: true },
    state: async () => grant,
    owner: async () => (o.owner === false ? null : { path: '/Applications/Agentic Complex.app', name: 'Agentic Complex', icon }),
    drops: o.drops ?? true,
  });
  const pushed: Array<Record<string, unknown>> = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  return {
    guide, calls, pushed,
    call: (op: string, ...args: unknown[]) => ops.get(op)!(args, page),
    grant: (s: string) => { grant = s; },
    move: (r: Rectangle | null) => { settings = r; },
  };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok());
};

test('the card stands under System Settings, follows it, and leaves with granted once the grant reads granted', async () => {
  const g = guideWith();
  const result = g.guide.open('accessibility', { x: 100, y: 700, width: 96, height: 28 });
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

test('where the list takes no drop, the card says so and starts no drag', async () => {
  const g = guideWith({ drops: false });
  void g.guide.open('inputMonitoring', { x: 0, y: 0, width: 10, height: 10 });
  await until(() => g.calls.includes('show'));
  g.call('grant.onState', 1);
  g.call('grant.drag');
  const drop = g.pushed.at(-1)?.drop;
  g.guide.stop();
  assert.equal(drop, false);
  assert.ok(!g.calls.some((c) => c.startsWith('drag ')));
});
