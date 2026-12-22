import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { doing, motionImportReason } from '../../src/features/character/labels';
import { VALENCE_CAUSES } from '../../src/features/character/tables';
import { useMmdSync } from '../../src/features/character/useHostCharacter';
import { WithQuery } from './withQuery';
import '../../src/i18n';

const STATE_PY = readFileSync(resolve(process.cwd(), '../agent/agentd/character/character_state.py'), 'utf-8');
/** The keys of a `NAME = {...}` dict in character_state.py. */
const pyKeys = (name: string) => [...new RegExp(`^${name} = \\{([^}]*)\\}`, 'm').exec(STATE_PY)![1]!.matchAll(/"(\w+)":/g)].map((m) => m[1]!);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('character labels', () => {
  it('words every activity character_state.py can report, guard and fly too', () => {
    const keys = pyKeys('DOING');
    expect(keys).toContain('guard');
    expect(keys.filter((k) => doing(k) === k || doing(k)!.includes('.'))).toEqual([]);
    expect(doing('guard')).toBe('戒备中');
    expect(doing('fly')).toBe('空中施术');
  });

  it('lists as causes only the VALENCE keys character_state.py takes', () => {
    expect([...VALENCE_CAUSES].sort()).toEqual(pyKeys('VALENCE').sort());
  });

  it('says a text-only character has no body to move, not that the renderer failed', () => {
    expect(motionImportReason('unsupported_character', 'si is text-only: it has no body to move')).toBe('当前角色只有文字，没有身体，不能使用动作；请切换到有身体的角色后再试');
  });
});

describe('useMmdSync', () => {
  it('stays idle and leaves no unhandled rejection when the sync read is refused', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const read = vi.spyOn(bridge.mmd, 'syncState').mockRejectedValue(Object.assign(new Error('agentd not ready'), { code: 'unavailable' }));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { result } = renderHook(() => useMmdSync(true), { wrapper: WithQuery });
      await waitFor(() => expect(read).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
      expect(result.current.running).toBe(false);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
