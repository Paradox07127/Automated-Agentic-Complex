// 诊断 › 模型调用: each bar is named by what agentd made the call for.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { WIRE_DIAG_BUDGET } from '../../src/mock/fixtures';
import { UsageCard } from '../../src/pages/diag/UsageCard';

afterEach(cleanup);

it("names the calls agentd records (memory extraction, a desktop task, live voice, a connection test), not by their ids", () => {
  const m = WIRE_DIAG_BUDGET.model!;
  const one = m.by_call.character_agent!;
  render(<UsageCard budget={{ ...WIRE_DIAG_BUDGET, model: { ...m, by_call: { memory_extract: one, desktop_task: one, live_voice: one, model_test: one } } }} loading={false} unread={null} />);
  const bars = within(screen.getByRole('list', { name: /调用/ })).getAllByRole('listitem').map((b) => b.textContent ?? '');
  expect(bars).toHaveLength(4);
  for (const id of ['memory_extract', 'desktop_task', 'live_voice', 'model_test']) expect(bars.join(' ')).not.toContain(id);
});
