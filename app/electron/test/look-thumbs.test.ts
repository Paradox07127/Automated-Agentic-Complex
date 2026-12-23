// The wardrobe's look pictures: the cache by character, package and looks, and when the renderer is asked to draw them.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LookThumbs, type ThumbsLink } from '../src/main/renderer/look-thumbs.ts';
import type { LooksRequest } from '../src/main/renderer/link.ts';
import { until } from './wait.ts';

type Writable<T> = { -readonly [K in keyof T]: T[K] };

const tmp = mkdtempSync(join(tmpdir(), 'thumbs-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

interface FakeLink extends Writable<ThumbsLink> {
  asked: LooksRequest[];
  /** What the next requests end with: the ids written, a failure code, or the failure itself. */
  answer: string[] | string | Error;
}

function fakeLink(): FakeLink {
  const link: FakeLink = {
    connected: true, hidden: false, currentCharacter: 'si', hello: { capabilities: ['capture_looks'] }, asked: [], answer: [],
    captureLooks: async (r) => {
      link.asked.push(r);
      if (link.answer instanceof Error) throw link.answer;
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

/** link.ts's failure: `failed` with the renderer's ack error, or with `disconnected` when the link was lost. */
const failure = (code: string, message: string) => Object.assign(new Error(message), { code });

test('after a timeout or a lost link the pictures are asked again only once the backoff passed, and drawn once the renderer answers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const [name, error] of [['timeout', failure('timeout', 'timeout')], ['link lost', failure('failed', 'disconnected')]] as const) {
    const link = fakeLink(), thumbs = new LookThumbs({ dir: join(tmp, `retry-${name}`), link, log: () => {} }), changed = drawn(thumbs);
    link.answer = error;
    thumbs.urls(source('si.acchar'));
    assert.ok(await until(1, () => link.asked.length === 1), name);
    await new Promise((r) => setTimeout(r, 20));
    thumbs.urls(source('si.acchar'));
    assert.equal(link.asked.length, 1, `${name}: not asked again within the backoff`);
    t.mock.timers.tick(1000);
    link.answer = ['default', 'summer'];
    thumbs.urls(source('si.acchar'));
    assert.ok(await until(1, () => changed.length === 1), name);
    assert.deepEqual(Object.keys(thumbs.urls(source('si.acchar'))), ['default', 'summer'], name);
    assert.equal(link.asked.length, 2, name);
  }
});

test('passing failures stop asking after the crash limit; a refusal by the renderer is asked once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const link = fakeLink(), thumbs = new LookThumbs({ dir: join(tmp, 'limit'), link, log: () => {} });
  link.answer = failure('timeout', 'timeout');
  for (let n = 1; n <= 6; n += 1) {
    thumbs.urls(source('si.acchar'));
    await new Promise((r) => setTimeout(r, 20));
    t.mock.timers.tick(60_000);
  }
  assert.equal(link.asked.length, 5, 'five timeouts in a row, then no more');
  link.answer = failure('failed', 'package unreadable');
  for (let n = 1; n <= 2; n += 1) {
    thumbs.urls(source('other.acchar'));
    await new Promise((r) => setTimeout(r, 20));
    t.mock.timers.tick(60_000);
  }
  assert.equal(link.asked.length, 6, 'the refused package once');
});
