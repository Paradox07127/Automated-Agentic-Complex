import { expect, it } from 'vitest';
import { pluginSaveChanges } from '../../src/shell/switches';

it('编码会话 turns its reading on with it', () => {
  expect(pluginSaveChanges('coding_sessions', true)).toEqual({ 'plugins.coding_sessions': true, agent_sessions: true });});
