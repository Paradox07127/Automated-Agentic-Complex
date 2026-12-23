// Browser-preview data of `stack.html#/bubble` (`demo=thought|confirm-danger`); native never reads it.
import { appNow } from '../../../bridge/clock';
import i18next from '../../../i18n';
import type { StackCard } from '../../stack/model';

type Obj = Record<string, unknown>;

const MIN = 60_000;
const THOUGHT = { id: 'd-bubble-thought', text: '测试又红了，像是同一个超时。', offer: '帮我看看', reply: '好，帮我看看报错', reason: 'error', at: 0, session_id: null };

/** The fake presence four minutes into her run, with a thought for `thought` only. */
export function bubblePresence(raw: unknown, demo?: string | null): unknown {
  if (window.agenticComplex || !raw || typeof raw !== 'object') return raw;
  const p = raw as Obj;
  const at = typeof p.sampled_at === 'number' ? p.sampled_at : Date.now() / 1000;
  return { ...p, thought: demo === 'thought' ? THOUGHT : null, role: { ...(p.role as Obj), doing: '正在执行 swift test', since: at - 4 * 60 } };
}

/** The stack cards the bubble reads in a preview: an approval for `confirm-danger`, none otherwise; null under the shell. */
export function bubbleCards(demo: string | null): StackCard[] | null {
  if (window.agenticComplex) return null;
  if (demo !== 'confirm-danger') return [];
  // ConfirmCard counts down on the page clock, which the fake bridge pins.
  const now = appNow();
  return [{
    id: 'bubble-a1',
    kind: 'approval',
    at: now - 2 * MIN,
    session: 'terminal',
    task_id: null,
    item: {
      id: 'bubble-a1', kind: 'approval', task_id: null, title: i18next.t('features:approval.titleFallback'), source: 'Codex │ 补桌面叠卡的设计说明', since: now - 2 * MIN,
      generation: 1, approval_kind: 'tool', agent: 'codex', display_session: 'bubble-s1', session_id: 'bubble-s1', tool: 'Bash',
      cmd: 'rm -rf build/ && swift build', cwd: '~/Endfield', dangerous: true,
      danger_rule: 'rm_recursive', options: ['allow', 'deny'], session_scope: null,
      dispatch: null, status: 'pending', window_s: 55, seconds_left: 48, fetched_at: now,
    },
  }];
}
