// agentd's `GET /stack`: no card, so a page shows only the cards it is given; `demo=confirm-danger` holds one dangerous approval.
import i18next from '../i18n';
import { hashQuery } from '../ui/pageQuery';
import { NOW } from './fixtures';
import { ok } from './respond';
import type { MockRoute } from './types';

const danger = () => ({
  id: 'bubble-a1', kind: 'approval', at: NOW - 120_000, session: 'terminal', task_id: null,
  item: {
    id: 'bubble-a1', kind: 'approval', task_id: null, title: i18next.t('features:approval.titleFallback'), source: 'Codex │ 补桌面叠卡的设计说明', since: NOW - 120_000,
    generation: 1, approval_kind: 'tool', agent: 'codex', display_session: 'bubble-s1', session_id: 'bubble-s1', tool: 'Bash', cmd: 'rm -rf build/ && swift build', cwd: '~/Endfield',
    dangerous: true, danger_rule: 'rm_recursive', options: ['allow', 'deny'], session_scope: null, dispatch: null, status: 'pending', window_s: 55, seconds_left: 48, fetched_at: NOW,
  },
});

export const routes: MockRoute[] = [
  { method: 'GET', path: '/stack', handler: () => {
    const cards = hashQuery().get('demo') === 'confirm-danger' ? [danger()] : [];
    return ok({ cards, history: [], pending_count: cards.length, notes: [], now: NOW });
  } },
  { method: 'POST', path: '/stack/cards/:card_id/collapse', handler: () => ok({ ok: true }) },
];
