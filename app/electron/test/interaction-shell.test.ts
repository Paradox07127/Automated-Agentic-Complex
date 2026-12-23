import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { interactionShell } from '../src/main/interaction/shell.ts';

function shellWith(t: TestContext, avatar_click: string) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [];
  const desktop = { quickInputOpen: false, notice() {}, pushState() {},
    openQuickInput() { calls.push('quickInput'); desktop.quickInputOpen = true; },
    closeQuickInput() { calls.push('close'); desktop.quickInputOpen = false; } };
  const shell = interactionShell({
    request: async (_method, path) => { calls.push(path); return { status: 202, body: '{}' }; },
    settings: () => ({ avatar_click }), saveSettings: async () => ({}), link: null, desktop: () => desktop,
    openChat: () => calls.push('chat'), onContextMenu: (at, held) => calls.push(`menu ${at.x},${at.y} ${held}`),
    onRingPointer() {}, log() {},
  });
  return { shell, desktop, click: () => shell.click({ kind: 'left', at: { x: 5, y: 6 }, region: null }),
    after: (ms: number) => { t.mock.timers.tick(ms); return calls.splice(0); } };
}

test('she answers a run of clicks once, as it ends; a double click opens the chat instead; each right click is one wheel', (t) => {
  const { shell, click, after } = shellWith(t, 'interact');
  click();
  assert.deepEqual(after(500), []);
  click();
  assert.deepEqual(after(790), []);
  assert.deepEqual(after(10), ['/interaction/tap']);
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['chat']);
  shell.click({ kind: 'right', at: { x: 300, y: 400 } });
  assert.deepEqual(after(0), ['/interaction/record', 'menu 300,400 false']);
});

test('set to 打开快速输入, a click opens it at once and she says nothing; a double click leaves only the chat open', (t) => {
  const { shell, desktop, click, after } = shellWith(t, 'quick_input');
  click();
  assert.deepEqual(after(0), ['quickInput']);
  assert.deepEqual(after(2000), []);
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['chat'], 'an input open before the double click stays');
  desktop.quickInputOpen = false;
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['quickInput', 'close', 'chat']);
});
