// The wardrobe's look pictures: what is drawn again and what stops being asked for.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PictureEffects } from '../src/common/camera-model.ts';
import { LookThumbs } from '../src/main/renderer/look-thumbs.ts';
import { settle, until } from './wait.ts';

test('another package version, an imported look and another picture effect draw her again and drop the old pictures; a refused package is asked once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thumbs-'));
  let asked = 0, refused = false, effects: PictureEffects = { rim: 1 };
  const drawn: unknown[] = [];
  const thumbs = new LookThumbs({ dir, log: () => {}, effects: () => effects, link: { connected: true, hidden: false, currentCharacter: 'si',
    captureLooks: async (r) => {
      asked += 1;
      drawn.push(r.effects);
      if (refused) throw Object.assign(new Error('package unreadable'), { code: 'failed' });
      for (const l of r.looks) writeFileSync(l.file, l.id);
      return r.looks.map((l) => l.id);
    } } });
  const looks = [{ id: 'default' }, { id: 'summer' }], source = { of: 'si', character: 'si', package: join(dir, 'a.acchar'), overlay: null, looks };
  try {
    for (const s of [source, { ...source, package: join(dir, 'b.acchar') }, { ...source, looks: [...looks, { id: 'mod_1' }] }]) {
      assert.deepEqual(thumbs.urls(s), {});
      assert.ok(await until(1, () => Object.keys(thumbs.urls(s)).length === s.looks.length));
      assert.equal(readdirSync(join(dir, 'si')).length, 1);
    }
    const last = { ...source, looks: [...looks, { id: 'mod_1' }] }, before = thumbs.urls(last);
    effects = { rim: 0 };
    assert.deepEqual(thumbs.urls(last), {});
    assert.ok(await until(1, () => Object.keys(thumbs.urls(last)).length === 3));
    assert.notEqual(thumbs.urls(last).summer, before.summer, 'an open page keeps the picture of an address it has');
    assert.equal(readdirSync(join(dir, 'si')).length, 1);
    assert.deepEqual(drawn, [{ rim: 1 }, { rim: 1 }, { rim: 1 }, { rim: 0 }]);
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

test('an effect changed while her pictures are drawn lets the drawing end, then draws her with the new one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thumbs-'));
  let effects: PictureEffects = {}, finish = (): void => {};
  const drawn: unknown[] = [];
  const thumbs = new LookThumbs({ dir, log: () => {}, effects: () => effects, link: { connected: true, hidden: false, currentCharacter: 'si',
    captureLooks: async (r) => {
      drawn.push(r.effects);
      if (drawn.length === 1) await new Promise<void>((done) => { finish = done; });
      try {
        for (const l of r.looks) writeFileSync(l.file, l.id);
      } catch {
        throw Object.assign(new Error('not written'), { code: 'failed' });
      }
      return r.looks.map((l) => l.id);
    } } });
  const source = { of: 'si', character: 'si', package: join(dir, 'a.acchar'), overlay: null, looks: [{ id: 'default' }] };
  const shown = () => until(1, () => Object.keys(thumbs.urls(source)).length === 1);
  try {
    thumbs.urls(source);
    effects = { highlight: 0 };
    thumbs.urls(source);
    finish();
    assert.ok(await shown());
    assert.equal(readdirSync(join(dir, 'si')).length, 1);
    effects = {};
    assert.ok(await shown());
    assert.deepEqual(drawn, [{}, { highlight: 0 }, {}]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page that reads again on each event gets every picture: of a long wardrobe, after a renderer busy once, and after a change meanwhile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = mkdtempSync(join(tmpdir(), 'thumbs-'));
  let effects: PictureEffects = {}, asked = 0;
  const thumbs = new LookThumbs({ dir, log: () => {}, effects: () => effects, link: { connected: true, hidden: false, currentCharacter: 'si',
    captureLooks: async (r) => {
      if (r.looks.length > 32) throw Object.assign(new Error('invalid'), { code: 'failed' });
      asked += 1;
      if (asked === 1) throw Object.assign(new Error('busy'), { code: 'busy' });
      if (asked === 2) {
        effects = { rim: 0 };
        read();
        throw Object.assign(new Error('not written'), { code: 'failed' });
      }
      for (const l of r.looks) writeFileSync(l.file, l.id);
      return r.looks.map((l) => l.id);
    } } });
  const source = { of: 'si', character: 'si', package: join(dir, 'a.acchar'), overlay: null, looks: Array.from({ length: 40 }, (_, i) => ({ id: `mod_${i}` })) };
  let shown = 0;
  const read = () => { shown = Object.keys(thumbs.urls(source)).length; };
  thumbs.events.subscribe(() => setImmediate(read));
  try {
    read();
    await settle(5);
    t.mock.timers.tick(5000);
    await settle(20);
    assert.deepEqual([shown, asked], [40, 4]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pictures\' folder that cannot be made does not fail the list of her looks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thumbs-'));
  try {
    writeFileSync(join(dir, 'si'), '');
    const thumbs = new LookThumbs({ dir, log: () => {}, effects: () => ({}), link: { connected: true, hidden: false, currentCharacter: 'si', captureLooks: async () => [] } });
    assert.deepEqual(thumbs.urls({ of: 'si', character: 'si', package: join(dir, 'a.acchar'), overlay: null, looks: [{ id: 'default' }] }), {});
    await settle(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a character name that is a path deletes nothing outside the pictures\' folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thumbs-'));
  try {
    mkdirSync(join(dir, 'elsewhere/kept'), { recursive: true });
    const thumbs = new LookThumbs({ dir: join(dir, 'thumbs'), log: () => {}, effects: () => ({}), link: { connected: false, hidden: false, currentCharacter: null,
      captureLooks: async () => [] } });
    assert.deepEqual(thumbs.urls({ of: 'si', character: '../elsewhere', package: join(dir, 'a.acchar'), overlay: null, looks: [] }), {});
    assert.deepEqual(readdirSync(join(dir, 'elsewhere')), ['kept']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
