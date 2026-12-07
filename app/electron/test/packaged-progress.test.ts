// A packaged launch whose seed tools take long shows a progress window while it prepares, with the migration's progress
// lines; a quick launch shows none. The tools are fakeTools plus a Node script in their place for the progress and the wait.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nodePorts, type PackagedPorts, preparePackaged, type PreparingView } from '../src/main/packaged.ts';
import { fakeTools, packagedApp, temp } from './packaged-app.ts';

/** The view's calls, in order. */
function recorder() {
  const events: string[] = [];
  const view: PreparingView = {
    open: () => { events.push('open'); },
    progress: (done, total) => { events.push(`${done}/${total}`); },
    close: () => { events.push('close'); },
  };
  return { events, view };
}

/** fakeTools' ports; a run of `tool` then runs `script` as an ES module in Node, its stdout going through the run port. */
function slowTools(seed: { version: string }, tool: string, script: string) {
  const tools = fakeTools(seed);
  const ports: PackagedPorts = {
    async run(file, args, log, progress) {
      const r = await tools.ports.run(file, args, log);
      if (!args.some((a) => a.endsWith(tool))) return r;
      return nodePorts.run(process.execPath, ['--input-type=module', '-e', script], log, progress);
    },
  };
  return { calls: tools.calls, ports };
}

const sleep = (ms: number) => `await new Promise((r) => setTimeout(r, ${ms}));`;
/** distribution_seed.py's output as Python prints it on Windows: progress lines, then the result, each ending in \r\n. */
const MIGRATION = `for (const line of ['progress 0 2', 'progress 1 2', 'progress 2 2']) { process.stdout.write(line + '\\r\\n'); ${sleep(150)} }
process.stdout.write('{"revision": "r2", "ids": ["fixture"]}\\r\\n');`;

test('a migration opens the window at its first progress line, updates it, and closes it before the launch goes on', async (t) => {
  const app = packagedApp(temp(t)), seed = { version: '1' }, tools = slowTools(seed, 'distribution_seed.py', MIGRATION), { events, view } = recorder();
  // A delay no run reaches: the window opens on the progress line.
  await preparePackaged(app.options, tools.ports, view, 60_000);
  assert.equal(events.length, 0);
  seed.version = '2';
  app.edit((d) => { d.buildVersion = '20261127.1'; });
  const launch = (await preparePackaged(app.options, tools.ports, view, 60_000))!;
  events.push('prepared');
  assert.deepEqual(events, ['open', '0/2', '1/2', '2/2', 'close', 'prepared']);
  assert.equal(tools.calls.at(-1)!.tool, 'distribution_seed.py');
  const catalog = String(JSON.parse(readFileSync(launch.configPath, 'utf8')).character_catalog);
  assert.match(catalog, /seed-20261127\.1[\\/]current\.json$/);
  // The progress lines and the result stay in the migration log.
  assert.equal(readFileSync(join(app.support, 'seed-migration.log'), 'utf8'),
    'progress 0 2\r\nprogress 1 2\r\nprogress 2 2\r\n{"revision": "r2", "ids": ["fixture"]}\r\n');
});

test('a launch still preparing after the delay opens the window without progress and closes it when done', { timeout: 10_000 }, async (t) => {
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

test('a failed migration closes the window and the launch goes on', async (t) => {
  const failing = `process.stdout.write('progress 0 1\\n'); ${sleep(50)} process.exit(2);`;
  const app = packagedApp(temp(t)), seed = { version: '1' }, tools = slowTools(seed, 'distribution_seed.py', failing), { events, view } = recorder();
  await preparePackaged(app.options, tools.ports, view, 60_000);
  app.edit((d) => { d.buildVersion = '20261127.1'; });
  assert.ok(await preparePackaged(app.options, tools.ports, view, 60_000));
  assert.deepEqual(events, ['open', '0/1', 'close']);
});
