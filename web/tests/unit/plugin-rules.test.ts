import { expect, it } from 'vitest';
import { pluginSaveChanges } from '../../src/shell/switches';

it('「AI 对话」 off turns every kernel off; 编码会话 turns its reading on with it, never off', () => {
  for (const pi of [true, false]) expect(pluginSaveChanges('light_ai', false, pi)).toEqual({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  expect(pluginSaveChanges('coding_sessions', true, true)).toEqual({ 'plugins.coding_sessions': true, agent_sessions: true });
  expect(pluginSaveChanges('coding_sessions', false, true)).toEqual({ 'plugins.coding_sessions': false });
});
