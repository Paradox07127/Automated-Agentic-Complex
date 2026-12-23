import { expect, it } from 'vitest';
import { type RunTools, toolOf, toolsAfter } from '../../src/data/runTools';

const feed = (...items: object[]): RunTools => items.reduce<RunTools>((t, d) => toolsAfter(t, JSON.stringify({ run_id: 'r', ...d })), {});
const start = (item_id: string, name: string) => ({ kind: 'tool_call', item_id, name, status: 'started' });

it('names the open call that started last; a bridge tool ends with its tool_result', () => {
  const calls = [start('10', 'older'), start('2', 'newer')];
  expect(toolOf(feed(...calls), 'r')).toBe('newer');
  expect(toolOf(feed(...calls, { kind: 'tool_result', item_id: '2:result', parent_item_id: '2', status: 'completed' }), 'r')).toBe('older');
  expect(toolOf(feed(...calls, ...['10', '2'].map((item_id) => ({ kind: 'tool_call', item_id, status: 'completed' }))), 'r')).toBeUndefined();
});
