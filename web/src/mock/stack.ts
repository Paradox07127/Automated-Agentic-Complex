// agentd's `GET /stack`: no card, so a page shows only the cards it is given; `demo=confirm-danger` holds one dangerous approval.
import type { WireApproval } from '../domain';
import { hashQuery } from '../ui/pageQuery';
import { NOW } from './fixtures';
import { ok } from './respond';
import type { MockRoute } from './types';

const danger = () => ({
  id: 'bubble-a1', kind: 'approval', at: NOW - 120_000, fetched_at: NOW, presentation: { mode: 'card', system_note: false },
  approval: {
    request_id: 'bubble-a1', generation: 1, display_session: 'bubble-s1', source: 'codex', session_id: 'bubble-s1', agent_id: null, tool_name: 'Bash', tool_summary: 'rm -rf build/ && swift build',
    kind: 'tool', dispatch: null, summary_truncated: false, summary_length: null, content_preview: null, content_preview_truncated: false, content_preview_length: 0, cwd: '~/Endfield',
    dangerous: true, danger_rule: 'rm_recursive', trace_id: null, options: ['allow', 'deny'], session_scope: null, status: 'pending', created_at: NOW / 1000 - 120, window_s: 55, seconds_left: 48,
  } satisfies WireApproval,
});

export const routes: MockRoute[] = [
  { method: 'GET', path: '/stack', handler: () => {
    const cards = hashQuery().get('demo') === 'confirm-danger' ? [danger()] : [];
    return ok({ cards, pending_count: cards.length, notes: [], now: NOW });
  } },
  { method: 'POST', path: '/stack/cards/:card_id/collapse', handler: () => ok({ ok: true }) },
];
