// The fake bridge's `app.onRuntime` pushes as the shell's does: the current snapshot at once, then each changed one.
import { describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/protocol';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('fake app.onRuntime', () => {
  it('pushes the current snapshot, then the new character after character.switchTo, also when still', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const got: RuntimeSnapshot[] = [];
    const stop = bridge.app.onRuntime((s) => got.push(s));
    await flush();
    expect(got.map((s) => s.character.current)).toEqual(['si']);
    expect(await bridge.character.switchTo('voice_a')).toEqual({ ok: true });
    await flush();
    expect(got.map((s) => s.character.current)).toEqual(['si', 'voice_a']);
    expect(got[1]!.revision).toBeGreaterThan(got[0]!.revision);
    expect(await bridge.app.runtime()).toEqual(got[1]);
    stop();
    await bridge.avatar.setVisible(false);
    await flush();
    expect(got).toHaveLength(2);
  });
});
