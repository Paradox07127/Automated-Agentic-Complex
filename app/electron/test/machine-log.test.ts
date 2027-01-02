import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { memoryCause } from '../../../protocol/errors/fault.ts';
import type { HelperResults } from '../src/common/ops.generated.ts';
import { MachineLog, machineOf } from '../src/main/machine-log.ts';

const START = Date.parse('2027-01-05T08:00:00Z'), GIB = 2 ** 30;

/** A machine of 32 GiB whose process 7 holds `held` GiB at each step, `used` GiB being in use. */
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'machine-'));
  mkdirSync(join(dir, 'logs'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = { now: START, active: true, used: 16, held: 4 as number | null, reads: 0 };
  const make = () => new MachineLog({ supportDir: dir, log: () => {}, active: () => world.active, now: () => world.now, read: async () => {
    world.reads += 1;
    const usage = (pid: number, gib: number) => ({ pid, root_pid: 1, parent_pid: 1, name: 'x', cpu_time_ns: 0, memory_bytes: gib * GIB, gpu_percent: null, gpu_memory_bytes: null });
    return { at_ns: 0, cpu_busy_ns: 0, cpu_total_ns: 0, memory_total_bytes: 32 * GIB, memory_used_bytes: world.used * GIB, gpu: null,
      usage: [usage(1, 1), ...(world.held === null ? [] : [usage(7, world.held)])] } as HelperResults['system.usage'];
  } });
  const run = async (log: MachineLog, steps: number, each = () => {}) => {
    for (let i = 0; i < steps; i += 1) {
      world.now += 10_000;
      each();
      await log.sample();
    }
  };
  return { path: join(dir, 'logs', 'memory.json'), world, make, run, line: (more = {}) => ({ t: new Date(world.now).toISOString(), pid: 7, ...more }) };
}

test('a process that filled the memory is told by the last reading it was in, not by the free memory after its end', async (t) => {
  const { world, make, run, line } = setup(t), log = make();
  await run(log, 60, () => { world.held! += 0.2; world.used = 15 + world.held!; });
  world.used = 31.5;
  await run(log, 1);
  world.held = null;
  world.used = 10;
  await run(log, 1);
  const { reading } = log.around(line());
  assert.ok(reading!.free < 0.05 && reading!.held! > 0.45, JSON.stringify(reading));
  assert.equal(reading!.rising, true);
});

test('one that holds what it loaded is not rising, and one without a number tells only the machine', async (t) => {
  const { make, run, line } = setup(t), log = make();
  await run(log, 60);
  assert.deepEqual(log.around(line()).reading, { free: 0.5, app: 0.15625, held: 0.125, rising: false });
  assert.deepEqual(log.around(line({ pid: undefined })).reading, { free: 0.5, app: 0.15625 });
});

test('a process that failed before any reading tells only the machine, and no reading stands in for one a minute old', async (t) => {
  const { world, make, run, line } = setup(t), log = make();
  assert.equal(log.around(line()).reading, null);
  await run(log, 3);
  assert.deepEqual(log.around(line({ pid: 8 })).reading, { free: 0.5, app: 0.15625 });
  world.now += 61_000;
  assert.equal(log.around(line()).reading, null);
});

test('nothing is read while the character is off the screen', async (t) => {
  const { world, make, run } = setup(t);
  world.active = false;
  await run(make(), 3);
  assert.equal(world.reads, 0);
});

test('the readings outlive a restart of the app, until they are old or the logs are cleared', async (t) => {
  const { world, make, run, line } = setup(t), log = make();
  await run(log, 2);
  log.save();
  assert.equal(make().around(line()).reading!.held, 0.125);
  world.now += 2 * 3_600_000;
  make().save();
  world.now -= 2 * 3_600_000;
  assert.equal(make().around(line()).reading, null);
  log.woke();
  const late = log.sample();
  log.clear();
  await late;
  assert.deepEqual(log.around(line()), { reading: null, woke: false });
});

test('readings that cannot be read for a while are kept, and a copy set aside goes with the logs', async (t) => {
  const { path, world, make, run, line } = setup(t), away = `${path}.away`, first = make();
  await run(first, 1);
  first.save();
  const old = line();
  renameSync(path, away);
  mkdirSync(path);
  const log = make();
  world.now += 120_000;
  await run(log, 1);
  log.save();
  rmSync(path, { recursive: true });
  renameSync(away, path);
  log.save();
  log.save();
  assert.deepEqual([old, line()].map((l) => make().around(l).reading?.held), [0.125, 0.125]);

  writeFileSync(path, '{');
  const cleared = make();
  assert.ok(existsSync(`${path}.unreadable`));
  cleared.clear();
  assert.equal(existsSync(`${path}.unreadable`), false);
});

test('a failure just after the computer woke is marked', (t) => {
  const { world, make, line } = setup(t), log = make();
  log.woke();
  world.now += 60_000;
  assert.equal(log.around(line()).woke, true);
  world.now += 120_000;
  assert.equal(log.around(line()).woke, false);
});

test('the machine is named by its active card', () => {
  assert.deepEqual(machineOf({ cpu: 'AMD64 Family 25 Model 97 Stepping 2, AuthenticAMD', memory: 31.2 * GIB, cardMemory: 23.6 * GIB,
    gpus: [{ vendorId: 0x1002, deviceId: 0x164e, active: false }, { vendorId: 0x10de, deviceId: 0x2684, active: true, driverVersion: '32.0.15.6094', deviceString: 'x' }] }),
  { cpu: 'amd 25-97', gpu: 'nvidia 2684', driver: '32.0.15.6094', ram: 31, vram: 24 });
});

test('a renderer\'s last words tell which memory ran out', () => {
  assert.deepEqual(['error: load_failed: vkAllocateMemory VK_ERROR_OUT_OF_DEVICE_MEMORY', 'error: VK_ERROR_OUT_OF_HOST_MEMORY', 'error: Vulkan device lost (VK_ERROR_DEVICE_LOST)', 'error: gpu_unavailable: D3D11 device removed (hr=0x887a0005)', 'MemoryError', 'error: no scene'].map(memoryCause),
    ['gpu_out_of_memory', 'out_of_memory', 'gpu_lost', 'gpu_lost', 'out_of_memory', null]);
});
