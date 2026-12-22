// The demo bridge's character import, which the browser demo and the e2e specs drive.
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';

afterEach(() => {
  window.location.hash = '';
});

describe('demo bridge · character import', () => {
  it('a cancelled conversion adds no character; an imported one has a card to edit', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const start = async (cancel: boolean) => {
      const r = await bridge.character.import({ step: 'inspect', folder: false });
      if (!r.ok) throw new Error(r.reason);
      const made = bridge.character.import({ step: 'start', task: r.task, index: 0, as: 'model', name: '小方', base: 'cedar' });
      if (cancel) {
        expect(await bridge.character.import({ step: 'cancel', task: 'other' })).toEqual({ ok: false });
        expect(await bridge.character.import({ step: 'cancel', task: r.task })).toEqual({ ok: true });
      }
      return made;
    };
    window.location.hash = '#/character?still=1&imp=vrm';
    const before = (await bridge.character.list()).length;
    expect(await start(true)).toMatchObject({ ok: false, reason: 'cancelled' });
    expect((await bridge.character.list()).length).toBe(before);
    expect((await bridge.character.importState()).running).toBe(false);
    const made = await start(false);
    if (!made.ok) throw new Error(made.reason);
    expect((await bridge.agentd.request('GET', `/characters/${made.id}/binding`)).status).toBe(200);
  });
});
