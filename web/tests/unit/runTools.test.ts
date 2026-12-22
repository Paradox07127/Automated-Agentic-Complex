// The tool a run is calling now, from its agent_item events.
import { describe, expect, it } from 'vitest';
import { type RunTools, toolOf, toolsAfter } from '../../src/data/runTools';

const feed = (...items: object[]): RunTools => items.reduce<RunTools>((t, d) => toolsAfter(t, JSON.stringify({ run_id: 'r', ...d })), {});
const start = (item_id: string, name: string) => ({ kind: 'tool_call', item_id, name, status: 'started' });
const done = (item_id: string) => ({ kind: 'tool_call', item_id, status: 'completed' });
// A bridge tool's end: agentd sends it as its own tool_result item that names the call it ends.
const result = (parent: string) => ({ kind: 'tool_result', item_id: `${parent}:result`, parent_item_id: parent, status: 'completed' });

describe('toolsAfter / toolOf', () => {
  it('a bridge tool closes on its tool_result', () => {
    const t = feed(start('A', 'knowledge_search'), result('A'));
    expect(toolOf(t, 'r')).toBeUndefined();
    expect('r' in t).toBe(false);
    expect(toolOf(feed(start('A', 'knowledge_search'), start('B', 'shell'), result('A'), done('B')), 'r')).toBeUndefined();
  });

  it('a tool_result opens no call', () => {
    expect(feed({ kind: 'tool_result', item_id: 'X', name: 'shell', status: 'started' })).toEqual({});
  });

  it('names the call that started last, whatever its id', () => {
    const t = feed(start('10', 'older'), start('2', 'newer'));
    expect(toolOf(t, 'r')).toBe('newer');
    expect(toolOf(toolsAfter(t, JSON.stringify({ run_id: 'r', ...done('2') })), 'r')).toBe('older');
  });
});
