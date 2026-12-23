// The wardrobe's look pictures: what is drawn again and what stops being asked for.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LookThumbs } from '../src/main/renderer/look-thumbs.ts';
import { until } from './wait.ts';

test('another package version, an imported look and other mod settings draw her again and drop the old pictures; a refused package is asked once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thumbs-'));
  let asked = 0, refused = false;
  const thumbs = new LookThumbs({ dir, log: () => {}, link: { connected: true, hidden: false, currentCharacter: 'si', hello: { capabilities: ['capture_looks'] },
    captureLooks: async (r) => {
      asked += 1;
      if (refused) throw Object.assign(new Error('package unreadable'), { code: 'failed' });
      for (const l of r.looks) writeFileSync(l.file, l.id);
      return r.looks.map((l) => l.id);
    } } });
  const looks = [{ id: 'default' }, { id: 'summer' }], source = { character: 'si', package: join(dir, 'a.acchar'), overlay: null, looks };
  try {
    for (const s of [source, { ...source, package: join(dir, 'b.acchar') }, { ...source, looks: [...looks, { id: 'mod_1' }] },
      { ...source, modSettings: { summer: { sleeves: 2 } } }]) {
      assert.deepEqual(thumbs.urls(s), {});
      assert.ok(await until(1, () => Object.keys(thumbs.urls(s)).length === s.looks.length));
      assert.equal(readdirSync(join(dir, 'si')).length, 1);
    }
    assert.equal(asked, 4);
    refused = true;
    const bad = { ...source, package: join(dir, 'c.acchar') };
    for (let n = 0; n < 3; n += 1) {
      thumbs.urls(bad);
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(asked, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
