// The windows a motion follow may pick from leave out the app's own, by window number first and by their titles after.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutOwnWindows } from '../src/main/stream/frames.ts';

test('the sources offered to follow leave out every window of the app on both systems and keep all others in their order', () => {
  const sources = [
    { id: 'screen:1:0', name: 'Agentic Complex' },
    { id: 'window:11:0', name: 'Editor' },
    // Windows: a desktop panel and the efw figure, by number; macOS: the main window, by number.
    { id: 'window:21:0', name: 'Agentic Complex Stack' },
    { id: 'window:22:0', name: '' },
    { id: 'window:23:0', name: 'Agentic Complex' },
    { id: 'window:12:0', name: 'Agentic Complex — notes.txt' },
    // A figure or panel the numbers missed.
    { id: 'window:31:0', name: 'Agentic Complex' },
    { id: 'window:32:0', name: 'Agentic Complex Stack' },
    { id: 'window:13:0', name: 'Browser' },
  ];
  assert.deepEqual(withoutOwnWindows(sources, ['window:21:0', 'window:22:0', 'window:23:1']).map(s => s.id),
    ['screen:1:0', 'window:11:0', 'window:12:0', 'window:13:0']);
  assert.deepEqual(withoutOwnWindows(sources.filter(s => s.name !== 'Agentic Complex' && s.name !== 'Agentic Complex Stack'), []).map(s => s.id),
    ['window:11:0', 'window:22:0', 'window:12:0', 'window:13:0']);
});
