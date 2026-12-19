// The wardrobe's look pictures: the cache by character, package and looks, and when the renderer is asked to draw them.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LOOK_THUMB_SIZE, LookThumbs, type ThumbsLink } from '../src/main/renderer/look-thumbs.ts';
import type { LooksRequest } from '../src/main/renderer/link.ts';
import { until } from './wait.ts';

type Writable<T> = { -readonly [K in keyof T]: T[K] };

const tmp = mkdtempSync(join(tmpdir(), 'thumbs-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

interface FakeLink extends Writable<ThumbsLink> {
  asked: LooksRequest[];
  /** What the next requests end with: the ids written, or a failure code. */
  answer: string[] | string;
}

function fakeLink(): FakeLink {
  const link: FakeLink = {
    connected: true, hidden: false, currentCharacter: 'si', hello: { capabilities: ['capture_looks'] }, asked: [], answer: [],
    captureLooks: async (r) => {
      link.asked.push(r);
      if (typeof link.answer === 'string') throw Object.assign(new Error(link.answer), { code: link.answer });
      for (const l of r.looks) if ((link.answer as string[]).includes(l.id)) writeFileSync(l.file, `png ${l.id}`);
      return r.looks.map((l) => l.id).filter((id) => (link.answer as string[]).includes(id));
    },
  };
  return link;
}

/** The characters of each `character.onLooks` event `thumbs` sends. */
function drawn(thumbs: LookThumbs): string[] {
  const got: string[] = [];
  thumbs.events.subscribe((e) => got.push((JSON.parse(e.data) as { character: string }).character));
  return got;
}

const source = (pkg: string, looks = [{ id: 'default' }, { id: 'summer' }]) => ({ character: 'si', package: join(tmp, pkg), overlay: null, looks });

test('without pictures the looks have no thumb and the renderer draws the missing ones at 276x256; drawn, they have their address and the page hears of it', async () => {
  const dir = join(tmp, 'a'), link = fakeLink();
  const thumbs = new LookThumbs({ dir, link, log: () => {} }), changed = drawn(thumbs);
  link.answer = ['default', 'summer'];
  assert.deepEqual(thumbs.urls(source('si-1.0.0.acchar')), {});
  assert.ok(await until(1, () => changed.length === 1));
  assert.deepEqual(changed, ['si']);
  assert.equal(link.asked.length, 1);
  const [asked] = link.asked;
  assert.deepEqual({ ...asked!, looks: asked!.looks.map((l) => l.id) },
    { package: join(tmp, 'si-1.0.0.acchar'), overlay: null, character: 'si', ...LOOK_THUMB_SIZE, looks: ['default', 'summer'] });
  assert.deepEqual(LOOK_THUMB_SIZE, { width: 276, height: 256 });
  assert.ok(asked!.looks.every((l) => l.file.startsWith(dir) && l.file.endsWith('.png')));
  assert.deepEqual(thumbs.urls(source('si-1.0.0.acchar')), {
    default: 'agentic-complex-ui://app/characters/si/looks/default.png', summer: 'agentic-complex-ui://app/characters/si/looks/summer.png' });
  assert.equal(link.asked.length, 1, 'nothing is drawn again');
  assert.equal(thumbs.bytes('si', 'summer')?.toString(), 'png summer');
  assert.equal(thumbs.bytes('si', 'winter'), null);
  assert.equal(thumbs.bytes('cedar', 'summer'), null);
  // Another app run reads them from the disk.
  const again = new LookThumbs({ dir, link, log: () => {} });
  assert.deepEqual(Object.keys(again.urls(source('si-1.0.0.acchar'))), ['default', 'summer']);
});

test('another package version, an imported or removed look start over: the old pictures go and all are drawn again', async () => {
  const dir = join(tmp, 'b'), link = fakeLink();
  const thumbs = new LookThumbs({ dir, link, log: () => {} }), changed = drawn(thumbs);
  link.answer = ['default', 'summer'];
  thumbs.urls(source('si-1.0.0.acchar'));
  assert.ok(await until(1, () => changed.length === 1));
  const before = readdirSync(join(dir, 'si'));
  assert.equal(before.length, 1);
  assert.deepEqual(thumbs.urls(source('si-1.1.0.acchar')), {}, 'the new version has none yet');
  assert.ok(await until(1, () => changed.length === 2));
  assert.equal(link.asked.length, 2);
  assert.deepEqual(link.asked[1]!.looks.map((l) => l.id), ['default', 'summer']);
  assert.ok(!existsSync(join(dir, 'si', before[0]!)), 'the old version\'s pictures are removed');
  assert.deepEqual(thumbs.urls(source('si-1.1.0.acchar', [{ id: 'default' }, { id: 'summer' }, { id: 'mod_1' }])), {});
  assert.ok(await until(1, () => link.asked.length === 3));
  assert.deepEqual(link.asked[2]!.looks.map((l) => l.id), ['default', 'summer', 'mod_1']);
});

test('nothing is drawn while she is hidden, the renderer is not linked or does not list capture_looks, or shows another character', async () => {
  const dir = join(tmp, 'c'), link = fakeLink();
  const thumbs = new LookThumbs({ dir, link, log: () => {} });
  link.hidden = true;
  assert.deepEqual(thumbs.urls(source('si.acchar')), {});
  link.hidden = false;
  link.connected = false;
  thumbs.urls(source('si.acchar'));
  link.connected = true;
  link.hello = { capabilities: ['capture'] };
  thumbs.urls(source('si.acchar'));
  link.hello = { capabilities: ['capture_looks'] };
  link.currentCharacter = 'cedar';
  thumbs.urls(source('si.acchar'));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(link.asked, []);
  link.currentCharacter = 'si';
  link.answer = ['default'];
  thumbs.urls(source('si.acchar'));
  assert.equal(link.asked.length, 1);
});

test('one request at a time; a failed one is not asked again for the same looks, a busy one is', async () => {
  const dir = join(tmp, 'd'), link = fakeLink();
  const thumbs = new LookThumbs({ dir, link, log: () => {} }), changed = drawn(thumbs);
  let release: () => void = () => {}, calls = 0;
  const slow = link.captureLooks;
  link.captureLooks = (r) => {
    calls += 1;
    return new Promise((resolve, reject) => { release = () => { slow(r).then(resolve, reject); }; });
  };
  link.answer = 'busy';
  thumbs.urls(source('si.acchar'));
  thumbs.urls(source('si.acchar'));
  assert.equal(calls, 1, 'the second waits for the first');
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(link.asked.length, 1);
  link.captureLooks = slow;
  link.answer = 'failed';
  thumbs.urls(source('si.acchar'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(link.asked.length, 2, 'busy is asked again');
  thumbs.urls(source('si.acchar'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(link.asked.length, 2, 'failed is not');
  assert.deepEqual(changed, [], 'nothing drawn, no event');
});

test('a picture whose file is gone has no thumb and is drawn again', async () => {
  const dir = join(tmp, 'e'), link = fakeLink();
  const thumbs = new LookThumbs({ dir, link, log: () => {} }), changed = drawn(thumbs);
  link.answer = ['default', 'summer'];
  thumbs.urls(source('si.acchar'));
  assert.ok(await until(1, () => changed.length === 1));
  const file = link.asked[0]!.looks[1]!.file;
  rmSync(file);
  assert.deepEqual(Object.keys(thumbs.urls(source('si.acchar'))), ['default']);
  assert.ok(await until(1, () => link.asked.length === 2));
  assert.deepEqual(link.asked[1]!.looks.map((l) => l.id), ['summer']);
});

test('the desktop\'s hidden layers and the drawn looks\' mod settings go with the request; other settings draw them again', async () => {
  const dir = join(tmp, 'f'), link = fakeLink();
  const thumbs = new LookThumbs({ dir, link, log: () => {} }), changed = drawn(thumbs);
  link.answer = ['default', 'summer'];
  const set = (hiddenLayers: string[], modSettings: Record<string, Record<string, number>>) =>
    ({ ...source('si.acchar'), hiddenLayers, modSettings });
  thumbs.urls(set(['horns'], { summer: { sleeves: 2 }, winter: { hood: 1 } }));
  assert.ok(await until(1, () => changed.length === 1));
  assert.deepEqual(link.asked[0]!.hidden_layers, ['horns']);
  assert.deepEqual(link.asked[0]!.mod_settings, { summer: { sleeves: 2 } }, 'only the looks it draws');
  assert.deepEqual(Object.keys(thumbs.urls(set(['horns'], { summer: { sleeves: 2 } }))), ['default', 'summer'], 'the same settings keep them');
  assert.deepEqual(thumbs.urls(set([], { summer: { sleeves: 2 } })), {}, 'shown horns draw them again');
  assert.ok(await until(1, () => changed.length === 2));
  assert.equal(link.asked[1]!.hidden_layers, undefined);
  thumbs.urls(set([], { summer: { sleeves: 3 } }));
  assert.ok(await until(1, () => changed.length === 3));
  assert.deepEqual(link.asked[2]!.mod_settings, { summer: { sleeves: 3 } });
});
