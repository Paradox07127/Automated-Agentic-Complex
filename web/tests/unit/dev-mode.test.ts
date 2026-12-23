// 开发者模式 (src/shell/devMode.ts) over a bridge whose config.json is `saved`.
import { afterEach, expect, test } from 'vitest';
import type { AgenticComplexBridge } from '../../src/bridge';
import { followDevMode, setDevMode } from '../../src/shell/devMode';

afterEach(() => {
  delete window.agenticComplex;
  localStorage.clear();
});

test.each([['1', true], ['0', false]])('a mode an older version kept in the page (%s) is saved once and still holds after a restart', async (old, on) => {
  const saved: Record<string, unknown> = { dev: !on };
  let fails = true;
  window.agenticComplex = { surface: 'main', app: {}, feed: {}, settings: {
    read: async () => ({ saved }), onChange: () => () => {},
    save: async (changes: object) => {
      if (fails) throw new Error('config_unreadable');
      Object.assign(saved, changes);
      return {};
    },
  } } as unknown as AgenticComplexBridge;
  localStorage.setItem('ef.devMode', old);
  await followDevMode();
  fails = false;
  await followDevMode();
  expect(saved.dev).toBe(on);
  saved.dev = !on;
  await followDevMode();
  expect(saved.dev).toBe(!on);
});

test('a choice made after the take-over failed is not undone by the old mode', async () => {
  const saved: Record<string, unknown> = {};
  let fails = true;
  window.agenticComplex = { surface: 'main', app: {}, feed: {}, settings: {
    read: async () => ({ saved }), onChange: () => () => {},
    save: async (changes: object) => {
      if (fails) return { error: 'config_unreadable' };
      Object.assign(saved, changes);
      return {};
    },
  } } as unknown as AgenticComplexBridge;
  localStorage.setItem('ef.devMode', '1');
  await followDevMode();
  fails = false;
  setDevMode(false);
  await new Promise((done) => setTimeout(done));
  await followDevMode();
  expect(saved.dev).toBe(false);
});
