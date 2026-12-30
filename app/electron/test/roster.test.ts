import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Roster } from '../src/main/roster.ts';
import { uiServer } from '../src/main/ui-scheme.ts';
import type { CharactersResponse } from '../../../web/src/bridge/agentd-routes.generated.ts';
import { listed } from './character-library.ts';
import { settle } from './wait.ts';

/** `answer`: agentd's, null while it is down. */
function rosterOf(answer: CharactersResponse | null) {
  const f = { answer, asked: 0, changes: 0 };
  const roster = new Roster({ json: async () => {
    f.asked += 1;
    if (f.answer === null) throw new Error('ECONNREFUSED');
    return { status: 200, body: f.answer as unknown as Record<string, unknown> };
  } }, () => { f.changes += 1; });
  return Object.assign(f, { roster });
}

test('a picture comes from the package agentd named, and from the one that took its file name once it is replaced', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roster-')), file = join(dir, '1.0.0.acchar'), f = rosterOf(null);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const install = (before: string, picture: string) => {
    rmSync(file, { force: true });
    writeFileSync(file, `${before}${picture}rest`);
    const st = statSync(file, { bigint: true });
    return { character: 'si', characters: [listed('si', { art: { portrait: { file, offset: before.length, size: picture.length, mark: `${st.size}-${st.mtimeNs}` } } })] };
  };
  const serve = uiServer(dir, null, (id, kind) => f.roster.art(id, kind));
  const portrait = async (id = 'si') => {
    const reply = await serve(`agentic-complex-ui://app/characters/${id}/portrait.png`);
    return reply.status === 200 ? reply.text() : reply.status;
  };
  assert.equal(await portrait(), 404, 'agentd is down');
  f.answer = install('head', 'first');
  assert.deepEqual([await portrait(), await portrait('birch')], ['first', 404]);
  const place = (f.answer.characters[0] as { art: { portrait: object } }).art.portrait;
  Object.assign(f.answer.characters[0]!, { stickers: { wave: place } });
  const sticker = async (name: string) => (await serve(`agentic-complex-ui://app/characters/si/stickers/${name}`)).status;
  assert.deepEqual([await sticker('wave.webp'), await sticker('bow.webp'), await sticker('wave.png')], [200, 404, 404]);
  const next = install('a longer head', 'second');
  assert.equal(await portrait(), 404, 'agentd has not read the new one');
  f.answer = next;
  assert.equal(await portrait(), 'second');
  rmSync(file);
  assert.equal(await portrait(), 404);
});

test('the first reader waits while agentd starts and hears when it does not come; after that the last answer stands while agentd is down', async () => {
  const f = rosterOf(null);
  let read = f.roster.read();
  void f.roster.agentdIs('starting');
  await f.roster.agentdIs('failed');
  await assert.rejects(read, { code: 'offline' });
  await assert.rejects(f.roster.read(), { code: 'offline' });
  // It runs, and is asked to restart before it has answered.
  const early = f.roster.agentdIs('running');
  void f.roster.agentdIs('stopped');
  void f.roster.agentdIs('starting');
  await early;
  read = f.roster.read();
  await settle();
  f.answer = { character: 'si', characters: [listed('si')] };
  await f.roster.agentdIs('running');
  assert.deepEqual(await read, f.answer);
  f.answer = null;
  assert.deepEqual(await f.roster.read(), { characters: [listed('si')] });
  assert.equal(f.changes, 1);
});

test('an answer that comes after a newer one is not taken', async () => {
  const replies: ((name: string) => void)[] = [];
  const roster = new Roster({ json: () => new Promise((end) => {
    replies.push((name) => end({ status: 200, body: { character: 'si', characters: [listed('si', { name })] } as unknown as Record<string, unknown> }));
  }) });
  const [first, second] = [roster.ask(), roster.ask()];
  replies[1]!('new');
  await second;
  replies[0]!('old');
  await first;
  assert.equal(roster.of('si')?.name, 'new');
});
