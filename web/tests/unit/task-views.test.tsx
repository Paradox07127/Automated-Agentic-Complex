import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectiveState, fromDelivery, fromTaskRow } from '../../src/domain';
import { ArtifactList } from '../../src/features/delivery';
import { RejectBox, TaskDrawer } from '../../src/features/task';
import { activeRunOf, DELIVERIES, NOW, pick, TASKS } from '../../src/mock/fixtures';
import { DLV_T1_V2, T1 } from '../../src/mock/fixtures/ids';
import { WIRE_DELIVERIES, WIRE_TASK_ROWS } from '../../src/mock/fixtures/wire/work';
import i18n from '../../src/i18n';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';
import { Steps } from '../../src/pages/tasks/Steps';

afterEach(cleanup);

const v2 = pick(DELIVERIES, DLV_T1_V2);

describe('delivery views', () => {
  it('counts opened artifacts instead of saying "viewed"', () => {
    render(<ArtifactList artifacts={v2.artifacts} canReveal />);
    expect(screen.getByText(/打开过/).textContent).toBe('产物 0/2 打开过');
    // Reveal sits in each row's ⋯ menu.
    const more = screen.getAllByRole('button', { name: /^更多操作：/ });
    expect(more).toHaveLength(2);
    fireEvent.click(more[0]!);
    expect(screen.getByRole('menuitem', { name: '在 Finder 中显示' })).toBeTruthy();
  });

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

  it('the drawer opens the requirement box before rejecting', () => {
    render(<TaskDrawer task={pick(TASKS, T1)} effective="waiting" now={NOW} delivery={v2} activeRun={activeRunOf(T1)} />);
    expect(screen.queryByText('驳回并继续')).toBeNull();
    fireEvent.click(screen.getByText('驳回'));
    expect(screen.getByText('驳回并继续')).toBeTruthy();
  });

  it('a stopped job offers neither accept / reject nor a resume agentd would refuse', () => {
    render(<TaskDrawer task={{ ...pick(TASKS, T1), status: 'cancelled' }} effective="stopped" now={NOW} delivery={v2} onAction={vi.fn()} />);
    expect(screen.queryByText('接受这一版')).toBeNull();
    expect(screen.queryByText('重新交派')).toBeNull();
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  });
});

describe('the viewed receipt watches the delivery itself', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('in the chat drawer, the 产物 rows, not the whole drawer', () => {
    const nodes: Element[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      observe(n: Element) {
        nodes.push(n);
      }
      disconnect() {}
    });
    render(<TaskDrawer task={pick(TASKS, T1)} effective="waiting" now={NOW} delivery={v2} onReceipt={vi.fn()} />);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.tagName).not.toBe('ASIDE');
    expect(nodes[0]!.textContent).toContain('产物');
    expect(nodes[0]!.closest('aside')).not.toBeNull();
  });
});

describe('a delivery whose checks failed', () => {
  const wire = {
    ...WIRE_DELIVERIES[0]!, delivery_version: 1, generation: 42, revision: 1,
    state: 'produced' as const, decided_at: null, presented_at: null, viewed_at: null, outcome: 'failed',
    artifacts: [{ ...WIRE_DELIVERIES[0]!.artifacts[0]!, self_checked: true, validation: { ok: false, checks: [{ check: 'calculation', ok: false, column: 'net' }] } }],
  };
  const delivery = fromDelivery(wire);

  it('shows failed checks and repair, without creating a review or claiming the first delivery is v43', () => {
    const task = fromTaskRow({ ...WIRE_TASK_ROWS[0]!, canonical_task_id: wire.canonical_task_id, state: 'failed', delivery: wire, run_id: wire.run_id });
    const view = deriveView({ tasks: [task], deliveries: [delivery], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false, offline: false }, emptyLocal());
    expect(view.pending).toEqual([]);
    expect(effectiveState(task, { pending: [{ task_id: task.id }] })).toBe('failed');
    expect(delivery.version).toBe(1);
    render(<TaskDrawer task={task} effective="failed" now={Date.now()} delivery={delivery} />);
    expect(screen.queryByRole('button', { name: '接受这一版' })).toBeNull();
    expect(screen.getByLabelText('产物检查失败').textContent).toContain('计算结果不符（net）');
    expect(screen.queryByText('已在运行 · 还没有计划')).toBeNull();
    expect(screen.queryByText('✓ 这一版已退回')).toBeNull();
  });
});

describe('the task editor header', () => {
  it('every class Editor reads from its CSS modules is a rule in that module', () => {
    const dir = resolve(__dirname, '../../src/pages/tasks');
    const src = readFileSync(resolve(dir, 'Editor.tsx'), 'utf8');
    const modules = [...src.matchAll(/^import (\w+) from '\.\/(\w+\.module\.css)';$/gm)];
    expect(modules.length).toBeGreaterThan(0);
    for (const [, name, file] of modules) {
      const css = readFileSync(resolve(dir, file!), 'utf8');
      const used = new Set([...src.matchAll(new RegExp(`\\b${name}\\.(\\w+)`, 'g'))].map((m) => m[1]!));
      for (const cls of used) expect(css, `${file} .${cls}`).toMatch(new RegExp(`\\.${cls}\\b`));
    }
  });
});

describe('steps', () => {
  afterEach(() => i18n.changeLanguage('zh-Hans'));

  it('lists the finished steps in the language of the page', async () => {
    await act(() => i18n.changeLanguage('en'));
    render(<Steps steps={[{ text: 'A', status: 'completed', since: null }, { text: 'B', status: 'completed', since: null }]} decision={null} />);
    expect(screen.getByText('A, B')).toBeTruthy();
  });
});
