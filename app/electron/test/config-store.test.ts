// In-memory ConfigStore (src/main/config-store.ts): cache hits with zero extra reads, write updates, external file change
// invalidation, deletion eviction, mutation isolation, and corrupt/non-object JSON refusal.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigStore, configStore, type ConfigStoreFs } from '../src/main/config-store.ts';
import { writeAtomic } from '../src/main/files.ts';
import { readObject, saveSettings, writeObject } from '../src/main/ops/settings.ts';

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'config-store-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('ConfigStore caches parsed config.json with zero extra readFileSync calls when unchanged', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ mute: false, stay_mode: 'roam', nested: { count: 1 } }));
    let reads = 0;
    const store = new ConfigStore({
      statSync: (p, o) => statSync(p, o),
      readFileSync: (p, enc) => {
        reads += 1;
        return readFileSync(p, enc);
      },
      writeAtomic,
    });

    assert.deepEqual(store.read(path), { mute: false, stay_mode: 'roam', nested: { count: 1 } });
    assert.equal(reads, 1);

    // Repeated reads (hot-path read/readOrEmpty and strict read) perform zero extra file reads.
    for (let i = 0; i < 20; i++) {
      assert.equal(store.readOrEmpty(path).stay_mode, 'roam');
      assert.equal(store.read(path)?.mute, false);
    }
    const strictCopy = store.readStrict(path);
    assert.equal(reads, 1);

    // Mutating the strict clone must not corrupt the cached value.
    strictCopy.mute = true;
    (strictCopy.nested as Record<string, unknown>).count = 999;
    assert.equal(store.read(path)?.mute, false);
    assert.deepEqual(store.readStrict(path).nested, { count: 1 });
    assert.equal(reads, 1);
  });
});

test('ConfigStore updates cache on write and invalidates automatically on external file edits and deletions', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    let reads = 0;
    const store = new ConfigStore({
      statSync: (p, o) => statSync(p, o),
      readFileSync: (p, enc) => {
        reads += 1;
        return readFileSync(p, enc);
      },
      writeAtomic,
    });

    // Missing file returns empty/null without reading.
    assert.deepEqual(store.readStrict(path), {});
    assert.equal(store.read(path), null);
    assert.equal(reads, 0);

    // Writing populates the cache so the next read does zero extra disk reads.
    store.write(path, { b: 2, a: 1, dropped: undefined });
    assert.deepEqual(store.readStrict(path), { a: 1, b: 2 });
    assert.equal('dropped' in store.readStrict(path), false);
    assert.equal(reads, 0);

    // External modification with updated mtime/size invalidates the cache.
    writeFileSync(path, JSON.stringify({ a: 10, stay_mode: 'stay' }));
    utimesSync(path, 2000, 2000);
    assert.deepEqual(store.read(path), { a: 10, stay_mode: 'stay' });
    assert.equal(reads, 1);

    // Subsequent read hits cache again.
    assert.equal(store.readOrEmpty(path).stay_mode, 'stay');
    assert.equal(reads, 1);

    // External modification with same size but different mtime invalidates the cache.
    writeFileSync(path, JSON.stringify({ a: 20, stay_mode: 'roam' }));
    utimesSync(path, 3000, 3000);
    assert.deepEqual(store.read(path), { a: 20, stay_mode: 'roam' });
    assert.equal(reads, 2);

    // External deletion evicts the cache.
    unlinkSync(path);
    assert.equal(store.read(path), null);
    assert.deepEqual(store.readStrict(path), {});
  });
});

test('ConfigStore refuses corrupt JSON and non-object JSON on readStrict while returning null on read', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    let reads = 0;
    const store = new ConfigStore({
      statSync: (p, o) => statSync(p, o),
      readFileSync: (p, enc) => {
        reads += 1;
        return readFileSync(p, enc);
      },
      writeAtomic,
    });

    writeFileSync(path, '{"mute": tru');
    utimesSync(path, 1000, 1000);
    assert.throws(() => store.readStrict(path), SyntaxError);
    assert.equal(store.read(path), null);
    assert.deepEqual(store.readOrEmpty(path), {});
    assert.equal(reads, 1, 'corrupt parse failure is cached for the unchanged stat stamp');

    writeFileSync(path, '[1, 2, 3]');
    utimesSync(path, 2000, 2000);
    assert.throws(() => store.readStrict(path), { message: 'config.json is not an object' });
    assert.equal(store.read(path), null);
    assert.equal(reads, 2);

    writeFileSync(path, 'null');
    utimesSync(path, 3000, 3000);
    assert.throws(() => store.readStrict(path), { message: 'config.json is not an object' });
    assert.equal(store.read(path), null);
    assert.equal(reads, 3);

    // Once repaired externally, reads succeed again.
    writeFileSync(path, JSON.stringify({ mute: true }));
    utimesSync(path, 4000, 4000);
    assert.deepEqual(store.readStrict(path), { mute: true });
    assert.equal(reads, 4);
  });
});

test('ConfigStore read hands each caller its own copy', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ mute: false, nested: { count: 1 } }));
    const store = new ConfigStore();
    const first = store.read(path)!;
    first.mute = true;
    (first.nested as Record<string, unknown>).count = 2;
    store.readOrEmpty(path).mute = true;
    assert.deepEqual(store.read(path), { mute: false, nested: { count: 1 } });
  });
});

test('ConfigStore tells a file replaced in place from the one it read by its full 64-bit file id', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    // Windows file ids pass 2^53; as a number, two of them can read as one.
    let file = 0n;
    const store = new ConfigStore({
      statSync: ((p: string, options?: { bigint: true }) => {
        const st = statSync(p, { bigint: true });
        const ino = (1n << 53n) + file;
        return options?.bigint ? Object.assign(st, { ino }) : { mtimeMs: Number(st.mtimeMs), size: Number(st.size), ino: Number(ino) };
      }) as ConfigStoreFs['statSync'],
      readFileSync: (p, enc) => readFileSync(p, enc),
      writeAtomic,
    });
    writeFileSync(path, JSON.stringify({ a: 1 }));
    utimesSync(path, 1000, 1000);
    assert.deepEqual(store.read(path), { a: 1 });
    writeFileSync(path, JSON.stringify({ a: 2 }));
    utimesSync(path, 1000, 1000);
    file = 1n;
    assert.deepEqual(store.read(path), { a: 2 });
  });
});

test('ops/settings readObject, writeObject and saveSettings share the ConfigStore cache and refuse corrupt JSON', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    configStore.invalidate(path);
    writeObject(path, { mute: false });
    assert.deepEqual(configStore.read(path), { mute: false });
    saveSettings(path, { mute: true });
    assert.equal(readObject(path).mute, true);
    assert.equal(configStore.readOrEmpty(path).mute, true);

    writeFileSync(path, '{bad');
    utimesSync(path, 5000, 5000);
    assert.throws(() => readObject(path), SyntaxError);
    assert.equal(configStore.read(path), null);
    configStore.invalidate(path);
  });
});
