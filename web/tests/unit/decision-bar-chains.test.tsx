import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SegMeter } from '../../src/charts';
import { SegMeterDemos } from '../../src/charts/SegMeter.demos';
import { ApprovalCard, DecisionBar, QuestionBox } from '../../src/features/approval';
import { PlanProgress } from '../../src/features/plan';
import { PlanProgressDemos } from '../../src/features/plan/PlanProgress.demos';
import { TaskDrawer } from '../../src/features/task';
import { TaskDrawerDemos } from '../../src/features/task/TaskDrawer.demos';
import { APPROVALS, NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { A2, Q1 } from '../../src/mock/fixtures/ids';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const demo = <T,>(list: Array<{ name: string; props: T }>, name: string): T => {
  const d = list.find((x) => x.name === name);
  if (!d) throw new Error(`no demo ${name}`);
  return d.props;
};

describe('DecisionBar on questions and reviews', () => {
  it('QuestionBox has no decision bar: 取消请求 in its foot, 提交回答 only once an answer is typed', () => {
    const { container } = render(<QuestionBox question={pick(QUESTIONS, Q1)} now={NOW} onCancel={() => {}} />);
    expect(container.querySelector('[data-stub="DecisionBar"]')).toBeNull();
    expect(screen.getByRole('button', { name: '取消请求' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull();
    fireEvent.change(screen.getByLabelText('写下回答'), { target: { value: '单列' } });
    expect(screen.getByRole('button', { name: '提交回答' })).toBeTruthy();
  });

  it('the drawer decision row is a review DecisionBar', () => {
    const { container } = render(<TaskDrawer {...demo(TaskDrawerDemos, 'review')} />);
    const bar = container.querySelector('[data-stub="DecisionBar"][data-kind="review"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(within(bar).getByRole('button', { name: '接受这一版' })).toBeTruthy();
    expect(within(bar).getByRole('button', { name: '驳回' })).toBeTruthy();
  });

  it('the compact desk QuestionBox keeps its one row of small buttons, no status tag; 提交回答 only once an answer is typed', () => {
    const { container } = render(<QuestionBox question={pick(QUESTIONS, Q1)} now={NOW} compact onCancel={() => {}} />);
    expect(container.querySelector('[data-stub="DecisionBar"]')).toBeNull();
    expect(container.querySelector('[data-stub="StatusTag"]')).toBeNull();
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull();
    fireEvent.change(screen.getByLabelText('写下回答'), { target: { value: '单列' } });
    for (const name of ['提交回答', '取消请求']) expect(screen.getByRole('button', { name }).getAttribute('data-size')).toBe('sm');
  });

  it('pressing 驳回 from the keyboard keeps focus on that button', () => {
    render(<TaskDrawer {...demo(TaskDrawerDemos, 'review')} />);
    const btn = screen.getByRole('button', { name: '驳回' });
    btn.focus();
    fireEvent.keyDown(btn, { key: 'Enter' });
    fireEvent.click(btn);
    expect(document.activeElement?.textContent).toBe('收起');
    expect(document.activeElement).toBe(btn);
  });

  it('secondaryEmphasis turns the primary into a secondary button; loading marks it busy', () => {
    render(<DecisionBar kind="review" secondaryEmphasis primary={{ label: '接受', loading: true }} />);
    const btn = screen.getByRole('button', { name: '接受' });
    expect(btn.getAttribute('data-variant')).toBe('secondary');
    expect(btn.getAttribute('aria-busy')).toBe('true');
  });
});

describe('chains and links', () => {
  it('approval links read 会话 ↗ without brackets', () => {
    const { container } = render(<ApprovalCard approval={pick(APPROVALS, A2)} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(screen.getByRole('button', { name: '会话 ↗' })).toBeTruthy();
    expect(container.textContent).not.toMatch(/\[(会话|时间线) ↗\]/);
  });
});

describe('charts', () => {
  it('a snapshot SegMeter says 重连后显示步骤', () => {
    const { container } = render(<SegMeter {...demo(SegMeterDemos, 'snapshot')} />);
    expect(container.textContent).toContain('重连后显示步骤');
  });

  it('a snapshot PlanProgress names no plan version: stored plan items carry none (runtime.py publish_plan)', () => {
    const props = demo(PlanProgressDemos, 'snapshot');
    const { container } = render(<PlanProgress {...props} />);
    expect(container.textContent).toContain('已保存的计划');
    expect(container.textContent).not.toMatch(/第 \d+ 版/);
    expect(container.textContent).not.toContain('重新连接');
  });
});
