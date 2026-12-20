import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pluginSaveChanges } from '../../src/shell/switches';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
});

describe('pluginSaveChanges', () => {
  it('「AI 对话」 on adds harness_bridge only for another kernel than Pi', () => {
    expect(pluginSaveChanges('light_ai', true, true)).toEqual({ 'plugins.light_ai': true });
    expect(pluginSaveChanges('light_ai', true, false)).toEqual({ 'plugins.light_ai': true, 'plugins.harness_bridge': true });
  });
  it('「AI 对话」 off turns both off whatever the kernel', () => {
    for (const pi of [true, false]) expect(pluginSaveChanges('light_ai', false, pi)).toEqual({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  });
  it('编码会话 turns its reading on with it, never off', () => {
    expect(pluginSaveChanges('coding_sessions', true, true)).toEqual({ 'plugins.coding_sessions': true, agent_sessions: true });
    expect(pluginSaveChanges('coding_sessions', false, true)).toEqual({ 'plugins.coding_sessions': false });
  });
});
