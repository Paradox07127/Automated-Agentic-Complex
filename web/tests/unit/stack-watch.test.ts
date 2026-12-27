import { cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentdResponse, StackPayload } from '../../src/bridge/protocol';
import { collapseCard, watchStack } from '../../src/bridge/stackWatch';
import { WIRE_APPROVALS } from '../../src/mock/fixtures/wire/work';
import { desktopHarness } from './desktopHarness';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const view = (...ids: string[]) => ({ cards: ids.map((id) => ({ id, kind: 'approval', at: 1, fetched_at: 1, approval: { ...WIRE_APPROVALS[0], request_id: id } })), pending_count: 1, notes: [], now: 9 });
const VOICE = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: 6, title: '麦克风被拒', phase: 'mic_denied' } as const;

it('a stack read answered after a newer stack event brings no settled approval back', async () => {
  let answer: (r: AgentdResponse<unknown>) => void = () => {};
  const h = desktopHarness('', { 'GET /stack': () => new Promise((r) => (answer = r)) });
  let shown: StackPayload['cards'] = [];
  const stop = watchStack((p) => (shown = p.cards));
  await h.push.cards(VOICE);
  await h.push.event('stack', view('a2'));
  answer({ status: 200, body: view('a1', 'a2') });
  await new Promise((r) => setTimeout(r, 0));
  expect(shown.map((c) => c.id)).toEqual(['a2', 'voice-hint']);
  stop();
});

it('shows no approval of an agentd the shell has lost', async () => {
  const h = desktopHarness('');
  const cards = vi.spyOn(h.bridge.stack, 'onCards');
  let shown: StackPayload['cards'] = [];
  const stop = watchStack((p) => (shown = p.cards));
  await h.push.cards(VOICE);
  await h.push.event('stack', view('a1'));
  expect(shown.map((c) => c.id)).toEqual(['a1', 'voice-hint']);
  cards.mock.calls[0]![0]({ now: 0, cards: [VOICE], offline: true });
  expect(shown.map((c) => c.id)).toEqual(['voice-hint']);
  stop();
});

it('shows an approval from before agentd was lost only once a new read lists it', async () => {
  let answer: (r: AgentdResponse<unknown>) => void = () => {};
  const h = desktopHarness('', { 'GET /stack': () => new Promise((r) => (answer = r)) });
  let shown: StackPayload['cards'] = [];
  const stop = watchStack((p) => (shown = p.cards));
  const native = vi.mocked(h.bridge.stack.onCards).mock.calls[0]![0];
  native({ now: 0, cards: [VOICE] });
  await h.push.event('stack', view('a1', 'a2'));
  native({ now: 0, cards: [VOICE], offline: true });
  native({ now: 0, cards: [VOICE] });
  expect(shown.map((c) => c.id)).toEqual(['voice-hint']);
  answer({ status: 200, body: view('a2') });
  await new Promise((r) => setTimeout(r, 0));
  expect(shown.map((c) => c.id)).toEqual(['a2', 'voice-hint']);
  stop();
});

it('puts each card away at whoever raised it', async () => {
  const h = desktopHarness('');
  const shell = vi.spyOn(h.bridge.stack, 'collapse').mockResolvedValue();
  const stop = watchStack(() => {});
  await h.push.cards(VOICE);
  await h.push.event('stack', view('a1'));
  await collapseCard('a1');
  await collapseCard('voice-hint');
  expect(h.posted('/stack/cards/a1/collapse')).toHaveLength(1);
  expect(shell.mock.calls).toEqual([['voice-hint']]);
  stop();
});
