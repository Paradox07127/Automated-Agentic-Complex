import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge';
import { DEMO_SCHEMA } from '../../src/mock/settings';
import { loadNative } from '../../src/pages/settings/native';

afterEach(() => {
  window.location.hash = '';
});

describe('settings/native.ts loadNative', () => {
  it('takes the schema the bridge serves, without a demo stand-in', async () => {
    const real = createFakeBridge({ surface: 'main', still: true });
    const empty: AgenticComplexBridge = { ...real, settings: { ...real.settings, schema: async () => [] } };
    const native = await loadNative(empty);
    expect(native.rows).toEqual({});
    const served = await loadNative(real);
    expect(Object.keys(served.rows)).toHaveLength(DEMO_SCHEMA.length);
    expect(served.saved.web).toBe(true);
  });
});
