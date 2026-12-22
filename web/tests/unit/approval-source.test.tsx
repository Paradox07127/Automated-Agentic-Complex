import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { type Approval } from '../../src/domain';
import { ApprovalCard } from '../../src/features/approval';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1, A2, S_5E10, S_C07A } from '../../src/mock/fixtures/ids';

// Approval cards name the agent and project, never the raw session id; a Select trigger carries its chosen label.

afterEach(cleanup);

describe('approval source line', () => {
  it('the main card shows the readable line and keeps the full id in the tooltip', () => {
    for (const [id, session] of [
      [A1, S_5E10],
      [A2, S_C07A],
    ] as const) {
      const { container, unmount } = render(<ApprovalCard approval={pick(APPROVALS, id)} />);
      const line = container.querySelector('[data-stub="ApprovalCard"] p span:not(code)') as HTMLElement;
      expect(line.textContent).not.toMatch(/claude:|own:/);
      expect(line.title).toContain(session);
      unmount();
    }
  });
});

const dispatchCard = (over: Partial<NonNullable<Approval['dispatch']>> = {}): Approval => ({
  ...pick(APPROVALS, A2),
  approval_kind: 'dispatch',
  display_session: null,
  cwd: null,
  scope_ok: false,
  session_scope: null,
  dispatch: { target: 'codex', cwd: '/w/p', prompt: '修好构建', source: 'text', utterance: null, modes: ['read_only', 'workspace_write'], mode: 'read_only', verify_cmd: null, cwd_from: { source: 'explicit' }, ...over },
});

describe('what a grant or a dispatch covers', () => {
  it('a session grant says what later calls it lets through', () => {
    const edits = { ...pick(APPROVALS, A2), session_scope: { kind: 'all_edits', detail: 'Bash(npm test)' } };
    const main = render(<ApprovalCard approval={edits} />);
    expect(main.container.textContent).toContain('工作区内的所有编辑及 mkdir/touch/rm/rmdir/mv/cp/sed');
    expect(main.container.textContent).toContain('Bash(npm test)');
    main.unmount();
    const { container } = render(<ApprovalCard approval={{ ...edits, session_scope: { kind: 'same_files', detail: 'a.swift\nb.swift' } }} />);
    expect(container.textContent).toContain('a.swift、b.swift');
  });

  it('a dispatch card shows its directory, where the directory came from and what was said', () => {
    const focus = render(<ApprovalCard approval={dispatchCard({ cwd_from: { source: 'focus', display_session: 'claude:5e10', state: 'thinking' } })} />);
    expect(focus.container.textContent).toContain('/w/p');
    expect(focus.container.textContent).toContain('取自焦点会话 claude:5e10（thinking）');
    focus.unmount();
    const voice = render(<ApprovalCard approval={dispatchCard({ source: 'voice', utterance: '让 Codex 修一下构建' })} />);
    expect(voice.container.textContent).toContain('让 Codex 修一下构建');
    expect(voice.container.textContent).toContain('指定的目录');
  });

  it('a dispatch card shows its prompt once', () => {
    const { container } = render(<ApprovalCard approval={{ ...dispatchCard(), tool: 'codex', cmd: '修好构建', content_preview: undefined }} />);
    expect(container.textContent!.split('修好构建')).toHaveLength(2);
  });
});

describe('expired receipt by card kind', () => {
  it('an expired dispatch says nothing started and offers no terminal', () => {
    const { container } = render(<ApprovalCard approval={{ ...dispatchCard(), seconds_left: 0 }} onOpenSession={() => {}} />);
    const receipt = container.querySelector('[data-stub="DecisionReceipt"]')!;
    expect(receipt.textContent).not.toContain('终端');
    expect(receipt.textContent).toContain('任务未派发');
  });
});
