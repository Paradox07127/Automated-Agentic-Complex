import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interactionShell } from '../src/main/interaction/shell.ts';

test('a run of clicks opens 快速输入 once as it ends, unless it is open; a double click opens the sessions page instead; each right click is one wheel', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [];
  let quickInputOpen = false;
  const shell = interactionShell({
    request: async (_method, path) => { calls.push(path); return { status: 202, body: '{}' }; },
    settings: () => ({ avatar_click: 'quick_input' }), saveSettings: async () => ({}), link: null,
    desktop: () => ({ quickInputOpen, openQuickInput: () => calls.push('quickInput'), notice() {}, pushState() {} }),
    openSessions: () => calls.push('sessions'), onContextMenu: (at, held) => calls.push(`menu ${at.x},${at.y} ${held}`),
    onRingPointer() {}, clickThroughChanged() {}, log() {},
  });
  const click = () => shell.click({ kind: 'left', at: { x: 5, y: 6 }, region: null });
  const after = (ms: number) => { t.mock.timers.tick(ms); return calls.splice(0); };
  click();
  assert.deepEqual(after(500), []);
  click();
  assert.deepEqual(after(790), []);
  assert.deepEqual(after(10), ['/interaction/tap', 'quickInput']);
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['sessions']);
  shell.click({ kind: 'right', at: { x: 300, y: 400 } });
  assert.deepEqual(after(0), ['/interaction/record', 'menu 300,400 false']);
  quickInputOpen = true;
  click();
  assert.deepEqual(after(2000).filter((c) => c === 'quickInput'), []);
});
