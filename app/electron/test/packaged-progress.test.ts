// A packaged launch whose seed tools take long shows a preparing window while it prepares; a quick launch shows none.
// The tools are fakeTools, held back for the wait.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PackagedPorts, preparePackaged, type PreparingView } from '../src/main/packaged.ts';
import { fakeTools, packagedApp, temp } from './packaged-app.ts';

/** The view's calls, in order. */
function recorder() {
  const events: string[] = [];
  const view: PreparingView = {
    open: () => { events.push('open'); },
    close: () => { events.push('close'); },
  };
  return { events, view };
}

test('a launch still preparing after the delay opens the window and closes it when done', { timeout: 10_000 }, async (t) => {
  const app = packagedApp(temp(t)), tools = fakeTools(), { events, view } = recorder();
  // character_tool.py runs until the window is open.
  const opened = new Promise<void>((resolve) => {
    const open = view.open;
    view.open = () => { open(); resolve(); };
  });
  const ports: PackagedPorts = {
    async run(file, args, log) {
      const r = await tools.ports.run(file, args, log);
      if (args.some((a) => a.endsWith('character_tool.py'))) await opened;
      return r;
    },
  };
  await preparePackaged(app.options, ports, view, 1);
  assert.deepEqual(events, ['open', 'close']);
});

test('a quick launch opens no window', async (t) => {
  const app = packagedApp(temp(t)), tools = fakeTools(), { events, view } = recorder();
  await preparePackaged(app.options, tools.ports, view);
  await preparePackaged(app.options, tools.ports, view);
  assert.equal(tools.calls.length, 1);
  assert.deepEqual(events, []);
});
