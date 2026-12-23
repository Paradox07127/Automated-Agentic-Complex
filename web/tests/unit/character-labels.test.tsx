import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { doing } from '../../src/features/character/labels';
import { VALENCE_CAUSES } from '../../src/features/character/tables';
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
    expect(doing('guard')).toBe('戒备');
    expect(doing('fly')).toBe('空中施术');
  });

  it('lists as causes only the VALENCE keys character_state.py takes', () => {
    expect([...VALENCE_CAUSES].sort()).toEqual(pyKeys('VALENCE').sort());
  });
});
