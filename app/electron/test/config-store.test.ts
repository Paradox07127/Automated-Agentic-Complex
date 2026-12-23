// In-memory ConfigStore (src/main/config-store.ts): cache hits with zero extra reads, write updates, external file change
// invalidation, deletion eviction, mutation isolation, corrupt/non-object JSON refusal, and the config.json.lock it shares
// with agentd.
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { ConfigStore, configStore, LOCK_STALE_MS, takeLock, type ConfigStoreFs } from '../src/main/config-store.ts';
import { writeAtomic } from '../src/main/files.ts';
import { saveSettings } from '../src/main/ops/settings.ts';

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'config-store-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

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
    store.update(path, () => ({ b: 2, a: 1, dropped: undefined }));
    assert.deepEqual(store.readStrict(path), { a: 1, b: 2 });
    assert.equal('dropped' in store.readStrict(path), false);
    assert.equal(reads, 0);

    // External modification with updated mtime/size invalidates the cache.
    writeFileSync(path, JSON.stringify({ a: 10, stay_mode: 'stay' }));
    utimesSync(path, 2000, 2000);
    assert.deepEqual(store.read(path), { a: 10, stay_mode: 'stay' });
    assert.equal(reads, 1);

    // Subsequent read hits cache again.
    assert.equal(store.read(path)!.stay_mode, 'stay');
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

test('Idle polls of a few config.json flags stat the file each time and copy nothing; a hand edit or an update shows on the next poll', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    let stats = 0, clones = 0;
    const store = new ConfigStore({ statSync: (p, o) => { stats += 1; return statSync(p, o); }, readFileSync, writeAtomic });
    writeFileSync(path, JSON.stringify({ desktop_hover_hints: false, stay_mode: 'roam', share_actions: true, padding: 'x'.repeat(9000) }));
    const clone = globalThis.structuredClone;
    globalThis.structuredClone = ((v: unknown, o?: StructuredSerializeOptions) => { clones += 1; return clone(v, o); }) as typeof structuredClone;
    try {
      // One idle second of index.ts: the hover hints once, her stay mode four times, the timeline and activity recorders
      // twice each, and the attention sampler's sensing once.
      for (let i = 0; i < 9; i += 1) assert.equal(store.peek(path)?.desktop_hover_hints, false);
      console.log(`IDLE config.json per second: statSync ${stats}, structuredClone ${clones}`);
      assert.deepEqual([stats, clones], [9, 0]);
      assert.equal(Object.isFrozen(store.peek(path)), true, 'the cached object cannot be changed through a peek');

      writeFileSync(path, JSON.stringify({ desktop_hover_hints: true }));
      utimesSync(path, 2000, 2000);
      assert.equal(store.peek(path)?.desktop_hover_hints, true, 'a hand edit shows on the next poll');
      store.update(path, (c) => ({ ...c, desktop_hover_hints: false }));
      assert.equal(store.peek(path)?.desktop_hover_hints, false, 'an update shows on the next poll');
      unlinkSync(path);
      assert.equal(store.peek(path), null, 'a deleted file reads as none');
    } finally {
      globalThis.structuredClone = clone;
    }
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

test('ConfigStore.update waits for a held config.json.lock, removes a stale one, and leaves none behind', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    const lock = `${path}.lock`;
    writeFileSync(lock, '');
    // Another process's hold: released 200 ms from now, while write blocks this thread.
    const release = new Worker(`setTimeout(() => require('node:fs').rmSync(${JSON.stringify(lock)}), 200)`, { eval: true });
    const started = Date.now();
    new ConfigStore().update(path, () => ({ mute: true }));
    assert.ok(Date.now() - started >= 150);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mute: true });
    assert.equal(existsSync(lock), false);
    void release.terminate();

    writeFileSync(lock, '');
    const old = (Date.now() - LOCK_STALE_MS - 5000) / 1000;
    utimesSync(lock, old, old);
    new ConfigStore().update(path, () => ({ mute: false }));
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mute: false });
    assert.equal(existsSync(lock), false);
  });
});

test('a holder whose config.json.lock went stale meanwhile, released late, leaves the lock of the one that took over', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json'), lock = `${path}.lock`;
    const releaseA = takeLock(path);
    const old = (Date.now() - LOCK_STALE_MS - 5000) / 1000;
    utimesSync(lock, old, old);
    const releaseB = takeLock(path);
    const ofB = readFileSync(lock, 'utf8');
    releaseA();
    assert.equal(existsSync(lock) ? readFileSync(lock, 'utf8') : null, ofB, 'the late release deletes no other hold');
    releaseB();
    assert.equal(existsSync(lock), false);
  });
});

test('of two writers removing the same stale config.json.lock, the later one leaves the lock the earlier one took since', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json'), lock = `${path}.lock`;
    writeFileSync(lock, '');
    const old = (Date.now() - LOCK_STALE_MS - 5000) / 1000;
    utimesSync(lock, old, old);
    const realStat = fs.statSync;
    let looks = 0, releaseA: (() => void) | null = null, ofA = '', heldByA: boolean | null = null, inside = false;
    // B finds the lock stale; before B removes it, A (which found it stale too) removes it and takes its own. B's next look
    // records whether A's lock was still there, then A lets go.
    fs.statSync = ((p: string, ...rest: unknown[]) => {
      const st = (realStat as (...a: unknown[]) => unknown)(p, ...rest);
      if (p !== lock || inside) return st;
      inside = true;
      looks += 1;
      if (looks === 1) {
        releaseA = takeLock(path);
        ofA = readFileSync(lock, 'utf8');
      } else if (looks === 2) {
        heldByA = existsSync(lock) && readFileSync(lock, 'utf8') === ofA;
        releaseA!();
      }
      inside = false;
      return st;
    }) as typeof fs.statSync;
    syncBuiltinESMExports();
    try {
      const releaseB = takeLock(path);
      assert.equal(heldByA, true, 'A held its lock until it let go; B took the lock only then');
      releaseB();
    } finally {
      fs.statSync = realStat;
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(lock), false);
  });
});

test('a config.json.lock that cannot be deleted fails no committed update and hides no error of the change', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    const lock = `${path}.lock`;
    // rmSync without recursive refuses a directory, as Windows refuses a file another process has open.
    const undeletable = (): void => {
      rmSync(lock);
      mkdirSync(lock);
    };
    new ConfigStore().update(path, () => {
      undeletable();
      return { mute: true };
    });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mute: true });

    rmSync(lock, { recursive: true });
    assert.throws(() => new ConfigStore().update(path, () => {
      undeletable();
      throw new Error('refused change');
    }), /refused change/);
  });
});

test('a save keeps the key agentd wrote while holding config.json.lock', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    const lock = `${path}.lock`;
    writeFileSync(path, JSON.stringify({ mute: false }));
    writeFileSync(lock, '');
    // agentd's hold: it writes its key and releases 200 ms from now, while the save blocks this thread.
    const agentd = new Worker(`setTimeout(() => {
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(path + '.tmp')}, JSON.stringify({ mute: false, voice: 'on' }));
      fs.renameSync(${JSON.stringify(path + '.tmp')}, ${JSON.stringify(path)});
      fs.rmSync(${JSON.stringify(lock)});
    }, 200)`, { eval: true });
    saveSettings(path, { mute: true });
    void agentd.terminate();
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mute: true, voice: 'on' });
  });
});

test('configStore.readStrict, configStore.update and saveSettings share the ConfigStore cache and refuse corrupt JSON', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    configStore.update(path, () => ({ mute: false }));
    assert.deepEqual(configStore.read(path), { mute: false });
    saveSettings(path, { mute: true });
    assert.equal(configStore.readStrict(path).mute, true);

    writeFileSync(path, '{bad');
    utimesSync(path, 5000, 5000);
    assert.throws(() => configStore.readStrict(path), SyntaxError);
    assert.equal(configStore.read(path), null);
    assert.throws(() => saveSettings(path, { mute: false }), SyntaxError);
    assert.equal(readFileSync(path, 'utf8'), '{bad');
    assert.equal(existsSync(`${path}.lock`), false);
  });
});
