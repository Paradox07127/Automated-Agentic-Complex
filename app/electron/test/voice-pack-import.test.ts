// `voice.importPack` against a fake agentd whose `POST /voice/packs` answers ndjson.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { PageSession } from '../src/common/page.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { flushLogs } from '../src/main/log.ts';
import { characterOps, type ImportPicker } from '../src/main/ops/character.ts';
import { opsContext } from './ops-context.ts';

const PACK = '/Users/demo/Downloads/si-20261130.1.endfield-voice';
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const OK = line({ event: 'result', ok: true, voice_id: 'si', version: '20261130.1', languages: ['ja', 'zh'], bound: { voice_id: 'si', language: 'zh' } });
const UPLOADED = line({ event: 'progress', stage: 'upload', fraction: 1 });

/** `reply.steps` are written in turn, a number waits that many ms first; `idleTimeout`: the client's own, in seconds. */
async function fixture(t: TestContext, idleTimeout?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-pack-'));
  const f = { pick: PACK as string | null, posted: [] as unknown[], reply: { status: 200, steps: [OK] as (string | number)[] } };
  const server = createServer(async (req, res) => {
    f.posted.push(await new Response(req as unknown as ReadableStream).json());
    res.writeHead(f.reply.status);
    for (const step of f.reply.steps) {
      if (typeof step === 'number') await new Promise((r) => setTimeout(r, step));
      else res.write(step);
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  writeFileSync(join(dir, 'config.json'), '{}');
  writeFileSync(join(dir, 'ui-runtime.json'), JSON.stringify({ base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ui_token: 'token' }));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  });
  const picker = { file: async () => f.pick } as unknown as ImportPicker;
  const ops = characterOps(opsContext(dir, { agentd: new AgentdClient(join(dir, 'ui-runtime.json'), idleTimeout) }), picker), page = new PageSession(() => {});
  return Object.assign(f, { import: () => ops['voice.importPack']!([{ character: 'si' }], page),
    running: () => (ops['character.importState']!([], page) as { running: boolean }).running });
}

const BOUND = { ok: true, voiceId: 'si', version: '20261130.1', languages: ['ja', 'zh'], bound: { voiceId: 'si', language: 'zh' } };

test('voice.importPack sends the picked pack for the character and waits out a pause past the client\'s idle timeout; a cancelled panel sends nothing', async (t) => {
  const f = await fixture(t, 0.2);
  f.reply.steps = [UPLOADED, 600, OK];
  assert.deepEqual(await f.import(), BOUND);
  f.pick = null;
  assert.deepEqual(await f.import(), { ok: false, reason: 'cancelled' });
  assert.deepEqual(f.posted, [{ path: PACK, character: 'si' }]);
});

test('voice.importPack says why a pack failed, and another import can start after', async (t) => {
  const f = await fixture(t);
  for (const [status, steps, reply] of [
    [200, [UPLOADED, line({ event: 'result', ok: false, error: 'base_mismatch', detail: 's2Gv5turbo.pth' })], { ok: false, reason: 'base_mismatch', detail: 's2Gv5turbo.pth' }],
    [503, [JSON.stringify({ error: 'no_tts' })], { ok: false, reason: 'no_tts' }],
    [200, [UPLOADED], { ok: false, reason: 'internal_error', detail: 'agentd ended the reply without a result line' }],
    [200, [OK], BOUND],
  ] as const) {
    f.reply = { status, steps: [...steps] };
    assert.deepEqual(await f.import(), reply);
    assert.equal(f.running(), false);
  }
});
