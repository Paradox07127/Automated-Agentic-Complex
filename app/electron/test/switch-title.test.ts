import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { TITLE_MAX_MS, TitleOverlay } from '../src/main/title/overlay.ts';
import { settle } from './wait.ts';

/** A switch from b to a under way, its title in a fake window whose page `loadURL` loads. */
function switching(loadURL: () => Promise<void>) {
  let loaded = () => {}, destroyed = false;
  const lines: string[] = [];
  const win = { webContents: { once: (_name: string, fn: () => void) => { loaded = fn; } }, isDestroyed: () => destroyed, loadURL,
    setBounds() {}, showInactive() {}, destroy: () => { destroyed = true; } };
  const title = new TitleOverlay({ url: 'agentic-complex-ui://app/stack.html#/title', makeWindow: () => win as unknown as BrowserWindow,
    toDip: (r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }), screen: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    names: (id) => ({ name: id, en: '' }), enabled: () => true, log: (line) => lines.push(line) });
  const view = { current: 'b', shown: 'b', agentd: 'b', failure: null };
  title.view({ ...view, pending: 'a', switching: false });
  title.view({ ...view, pending: null, switching: true });
  return { lines, load: () => loaded(), gone: () => destroyed };
}

test('a title whose page never loads, or whose switch never ends, does not stay over the screen', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    for (const loads of [false, true]) {
      const t = switching(async () => {});
      if (loads) t.load();
      mock.timers.tick(TITLE_MAX_MS - 1);
      assert.equal(t.gone(), false);
      mock.timers.tick(1);
      assert.equal(t.gone(), true);
    }
  } finally {
    mock.timers.reset();
  }
});

test('a page that fails to load closes its title, with no unhandled rejection that would end the app', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const t = switching(() => Promise.reject(new Error('ERR_FILE_NOT_FOUND (-6)')));
    await settle(20);
    assert.deepEqual([t.gone(), t.lines.length, unhandled], [true, 1, []]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
