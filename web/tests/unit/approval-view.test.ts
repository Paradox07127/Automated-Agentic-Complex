import { expect, it } from 'vitest';
import { fromInteraction } from '../../src/domain';
import { roleView } from '../../src/features/approval';
import { NOW } from '../../src/mock/fixtures';
import { WIRE_INTERACTION_APPROVAL } from './interactionApproval';

const view = (data: object) => roleView(fromInteraction({ ...WIRE_INTERACTION_APPROVAL, data: { ...WIRE_INTERACTION_APPROVAL.data!, ...data } }, NOW));

it.each([
  ['a command', { source: 'codex', agent: 'Codex', title: 'Bash', kind: 'execute', locations: null, raw_input: { command: ['rm', '-rf', 'build'] } }, 'Codex', ['rm -rf build']],
  ['a file it writes', { source: 'pi', agent: 'Pi', title: 'write', kind: 'edit', locations: ['/w/plan.md'], raw_input: { path: 'plan.md', content: 'draft' } }, 'Pi', ['"content": "draft"', '/w/plan.md']],
  ["agentd's own tool", { source: 'agentd', title: '取消提醒', kind: 'other', raw_input: { reminder_id: 'rem-3', when: { at: '15:00' } } }, '', ['reminder_id：rem-3', 'when：{"at":"15:00"}']],
  ['a harness this page does not know', { source: 'gemini', agent: 'Gemini', title: 'Shell', kind: 'execute', locations: ['/w'], raw_input: { command: 'make' } }, 'Gemini', ['make\n/w']],
])('an approval shows all of what it allows: %s', (_name, preview, agent, shown) => {
  const v = view({ preview });
  expect(v.source).toContain(agent);
  for (const text of shown) expect(v.previewText).toContain(text);
});

it('answers with the words agentd offered, whatever the page language', () => {
  const options = [{ label: 'Allow' }, { label: 'Allow for this conversation' }, { label: 'Deny' }];
  const v = view({ questions: [{ id: 'decision', question: 'Allow?', options }], approval_answers: ['allow', 'allow_session', 'deny'] });
  expect((['allow', 'allow_session', 'deny'] as const).map((verdict) => v.action(verdict).answers)).toEqual(options.map((o) => ({ decision: [o.label] })));
});
