import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvalDecision } from '../../src/domain/bodies';
import { ApprovalCard } from '../../src/features/approval';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1 } from '../../src/mock/fixtures/ids';

// A deny may carry one line of reason for the coding tool; an expired hook card says where the call went.

afterEach(cleanup);

const tool = pick(APPROVALS, A1);

describe('deny with a reason', () => {
  it('详情 opens a reason field whose Enter denies with that reason', () => {
    const onDecide = vi.fn();
    render(<ApprovalCard approval={tool} onDecide={onDecide} />);
    expect(screen.queryByRole('textbox', { name: '拒绝理由' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    const field = screen.getByRole('textbox', { name: '拒绝理由' });
    fireEvent.change(field, { target: { value: '  换到 build 目录再跑 ' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onDecide).toHaveBeenCalledWith('deny', undefined, '换到 build 目录再跑');
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it('Esc in the field folds it away without deciding; Enter while composing does not send', () => {
    const onDecide = vi.fn();
    render(<ApprovalCard approval={{ ...tool, dangerous: true }} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    const field = screen.getByRole('textbox', { name: '拒绝理由' });
    fireEvent.change(field, { target: { value: '不要' } });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(screen.getByRole('textbox', { name: '拒绝理由' })).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: '拒绝理由' })).toBeNull();
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('Esc that cancels a composition in the field neither folds it nor denies', () => {
    const onDecide = vi.fn();
    render(<ApprovalCard approval={tool} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    const field = screen.getByRole('textbox', { name: '拒绝理由' });
    fireEvent.change(field, { target: { value: 'bu' } });
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    expect(screen.getByRole('textbox', { name: '拒绝理由' })).toBeTruthy();
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('the body carries the reason only with a deny that has one', () => {
    expect(approvalDecision(tool, 'deny', undefined, ' 换个目录 ')).toEqual({ generation: tool.generation, decision: 'deny', message: '换个目录' });
    expect(approvalDecision(tool, 'deny', undefined, '  ')).toEqual({ generation: tool.generation, decision: 'deny' });
    expect(approvalDecision(tool, 'allow', undefined, '好')).toEqual({ generation: tool.generation, decision: 'allow' });
  });
});
