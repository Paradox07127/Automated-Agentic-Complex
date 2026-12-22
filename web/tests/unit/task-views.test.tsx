import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectiveState, fromDelivery, fromTaskRow } from '../../src/domain';
import { ArtifactList } from '../../src/features/delivery';
import { RejectBox } from '../../src/features/task';
import { DELIVERIES, pick } from '../../src/mock/fixtures';
import { DLV_T1_V2 } from '../../src/mock/fixtures/ids';
import { WIRE_DELIVERIES, WIRE_TASK_ROWS } from '../../src/mock/fixtures/wire/work';
import { Artifacts } from '../../src/pages/tasks/Artifacts';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';

afterEach(cleanup);

const v2 = pick(DELIVERIES, DLV_T1_V2);

describe('delivery views', () => {
  // open.artifact takes an absolute path only; the relative one names no file.
  it('Enter, a click and 打开 in ⋯ open an artifact by its absolute path', () => {
    const onOpen = vi.fn();
    render(<ArtifactList artifacts={v2.artifacts} onOpen={onOpen} />);
    const row = screen.getByLabelText('产物，回车打开').querySelector('tbody tr')!;
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.click(row.querySelector('td')!);
    fireEvent.click(screen.getAllByRole('button', { name: /^更多操作：/ })[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: /^打开/ }));
    const abs = v2.artifacts[0]!.absolute_path;
    expect(abs.startsWith('/')).toBe(true);
    expect(onOpen.mock.calls).toEqual([[abs], [abs], [abs]]);
  });

  it('复制路径 in ⋯ copies without opening the artifact', () => {
    const onOpen = vi.fn();
    const onCopyPath = vi.fn();
    render(<ArtifactList artifacts={v2.artifacts} onOpen={onOpen} onCopyPath={onCopyPath} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^更多操作：/ })[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: '复制路径' }));
    expect(onCopyPath).toHaveBeenCalledWith(v2.artifacts[0]!.absolute_path);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('reject and drawer', () => {
  it('驳回并继续 stays disabled until a requirement is written', () => {
    const onSubmit = vi.fn();
    render(<RejectBox kernelName="Codex" onSubmit={onSubmit} />);
    const btn = screen.getByText('驳回并继续').closest('button')!;
    // Disabled Btn stays focusable: it sets aria-disabled, not the disabled attribute.
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(btn);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '按作者拆一列' } });
    expect(btn.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(btn);
    expect(onSubmit).toHaveBeenCalledWith('按作者拆一列', true);
  });
});

describe('a delivery whose checks failed', () => {
  const wire = {
    ...WIRE_DELIVERIES[0]!, delivery_version: 1, generation: 42, revision: 1,
    state: 'produced' as const, decided_at: null, presented_at: null, viewed_at: null, outcome: 'failed',
    artifacts: [{ ...WIRE_DELIVERIES[0]!.artifacts[0]!, self_checked: true, validation: { ok: false, checks: [{ check: 'calculation', ok: false, column: 'net' }] } }],
  };
  const delivery = fromDelivery(wire);

  it('shows failed checks on the task page, without creating a review or claiming the first delivery is v43', () => {
    const task = fromTaskRow({ ...WIRE_TASK_ROWS[0]!, canonical_task_id: wire.canonical_task_id, state: 'failed', delivery: wire, run_id: wire.run_id });
    const view = deriveView({ tasks: [task], deliveries: [delivery], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false, offline: false }, emptyLocal());
    expect(view.pending).toEqual([]);
    expect(effectiveState(task, { pending: [{ task_id: task.id }] })).toBe('failed');
    expect(delivery.version).toBe(1);
    const noop = () => {};
    render(<Artifacts delivery={delivery} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} />);
    const a = delivery.artifacts[0]!;
    expect(screen.getByRole('button', { name: `${a.name} v${a.version}` }).title).toContain('检查未通过：计算结果不符（net）');
  });
});
