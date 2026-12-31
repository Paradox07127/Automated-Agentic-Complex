import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { CharacterSwitch } from '../src/common/switch.ts';
import { TITLE_MAX_MS, TitleOverlay } from '../src/main/title/overlay.ts';
import { settle } from './wait.ts';

function switching() {
  const windows: { loaded: ReturnType<typeof Promise.withResolvers<void>>; name: string; visible: boolean; closed: boolean }[] = [];
  const options = { enabled: true, hidden: false, fail: false };
  const makeWindow = () => {
    if (options.fail) throw new Error('window unavailable');
    const w = { loaded: Promise.withResolvers<void>(), name: '', visible: false, closed: false };
    windows.push(w);
    return {
      loadURL(url: string) {
        w.name = new URLSearchParams(url.split('?')[1]).get('name')!;
        return w.loaded.promise;
      },
      isDestroyed: () => w.closed, setBounds() {}, showInactive() { w.visible = true; }, destroy() { w.closed = true; },
    } as unknown as BrowserWindow;
  };
  const title = new TitleOverlay({ url: 'agentic-complex-ui://app/stack.html#/title', makeWindow,
    toDip: (r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }), screen: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    names: (id) => ({ name: id, en: '' }), enabled: () => options.enabled && !options.hidden, log() {} });
  const sw = new CharacterSwitch({
    agentdRunning: () => false, setAgentdCharacter: async () => ({ kind: 'changed', changed: true }), readAgentd: async () => null,
    setCharacter: () => true, prepareCharacter() {}, restartAvatar() {}, restartAgentd() {}, persist: () => true, remembered: () => null, passOver: id => id,
    renderable: () => !options.hidden, known: () => true, log() {}, record() {},
  });
  sw.onUserSwitch = (id) => void title.open(id);
  sw.onChange = (view) => title.view(view);
  sw.avatar({ kind: 'current', id: 'first' });
  return { sw, title, windows, options };
}

test('the title names the selected character, skips superseded choices and closes after the switch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { sw, windows } = switching();
  const choices = [sw.switchOutcome('second')];
  await settle();
  assert.equal(windows[0]?.name, 'second');
  choices.push(sw.switchOutcome('skipped'), sw.switchOutcome('last'));
  sw.avatar({ kind: 'changed', id: 'second' });
  await settle();
  assert.deepEqual(windows.map(w => w.name), ['second', 'last']);
  for (const w of windows) w.loaded.resolve();
  sw.avatar({ kind: 'changed', id: 'last' });
  await Promise.all(choices);
  assert.deepEqual(windows.map(w => [w.visible, w.closed]), [[false, true], [true, false]]);
  t.mock.timers.tick(TITLE_MAX_MS - 1);
  assert.ok(windows[1]!.closed);
});

test('no title on a reload, a library operation, a hidden character or a disabled title', async () => {
  const { sw, windows, options } = switching();
  await sw.switchOutcome('first');
  const reload = sw.reload();
  sw.avatar({ kind: 'changed', id: 'first' });
  await reload;
  await sw.hold(async choose => {
    const changing = choose('second');
    sw.avatar({ kind: 'changed', id: 'second' });
    await changing;
  });
  options.enabled = false;
  const changing = sw.switchOutcome('third');
  sw.avatar({ kind: 'changed', id: 'third' });
  await changing;
  options.enabled = true;
  options.hidden = true;
  await sw.switchOutcome('fourth');
  assert.deepEqual(windows, []);
});

test('a stalled, stopped or failed title cannot block a switch or show up later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const mode of ['timeout', 'stop', 'create', 'load', 'hidden', 'refused'] as const) {
    const { sw, title, options, windows } = switching();
    options.fail = mode === 'create';
    const result = sw.switchOutcome('next');
    if (mode === 'timeout') t.mock.timers.tick(TITLE_MAX_MS);
    if (mode === 'stop') title.stop();
    if (mode === 'hidden') options.hidden = true;
    if (mode === 'refused') sw.avatar({ kind: 'failed', id: 'next', reason: 'load_failed' });
    else sw.avatar({ kind: 'changed', id: 'next' });
    assert.equal((await result).kind, mode === 'refused' ? 'failed' : 'switched', mode);
    if (mode === 'load') windows[0]!.loaded.reject(new Error('page unavailable'));
    else windows[0]?.loaded.resolve();
    await settle();
    if (mode !== 'create') assert.deepEqual([windows[0]!.closed, windows[0]!.visible], [true, false], mode);
  }
});
