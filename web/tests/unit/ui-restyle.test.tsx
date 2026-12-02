// Restyled base components keep their props; buttons are capsules with a round icon slot.
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Btn, Empty, SecHead, Tabs } from '../../src/ui';

afterEach(cleanup);

describe('Btn', () => {
  it('shows tip while enabled and the disabled reason while disabled', () => {
    const { rerender } = render(<Btn variant="link" tip="打开这个会话">去终端</Btn>);
    expect(screen.getByRole('button', { name: '去终端' }).getAttribute('title')).toBe('打开这个会话');
    rerender(<Btn variant="link" tip="打开这个会话" disabled disabledReason="没有会话关联">去终端</Btn>);
    expect(screen.getByRole('button', { name: /去终端/ }).getAttribute('title')).toBe('没有会话关联');
  });

  it('draws the round icon slot on primary, secondary and danger; a check by default, after the Kbd', () => {
    const { container } = render(
      <Btn variant="primary" kbd="⏎">
        批准
      </Btn>,
    );
    const button = screen.getByRole('button');
    expect(button.getAttribute('data-tail')).toBe('check');
    expect(container.querySelector('kbd')?.textContent).toBe('⏎');
    expect(button.lastElementChild?.getAttribute('aria-hidden')).toBe('true');
    expect(button.lastElementChild?.querySelector('svg')).not.toBeNull();
    expect(button.textContent).toBe('批准⏎');
  });

  it('puts tail, else icon, in the slot; small buttons get a slot only with tail', () => {
    const { rerender } = render(
      <Btn variant="secondary" icon="plus" tail="look">
        屏幕识读
      </Btn>,
    );
    expect(screen.getByRole('button').getAttribute('data-tail')).toBe('look');
    rerender(
      <Btn variant="primary" icon="plus">
        新建
      </Btn>,
    );
    expect(screen.getByRole('button').getAttribute('data-tail')).toBe('plus');
    rerender(
      <Btn variant="primary" size="sm" icon="plus">
        新建
      </Btn>,
    );
    const small = screen.getByRole('button');
    expect(small.getAttribute('data-tail')).toBeNull();
    expect(small.firstElementChild?.getAttribute('data-icon')).toBe('plus');
    rerender(
      <Btn variant="primary" size="sm" tail="look">
        屏幕识读
      </Btn>,
    );
    expect(screen.getByRole('button').getAttribute('data-tail')).toBe('look');
  });

  it('keeps a leading icon and no slot on ghost and text', () => {
    for (const variant of ['ghost', 'text'] as const) {
      const { container, unmount } = render(
        <Btn variant={variant} icon="plus">
          新建
        </Btn>,
      );
      const button = screen.getByRole('button');
      expect(button.getAttribute('data-tail')).toBeNull();
      expect(button.firstElementChild?.getAttribute('data-icon')).toBe('plus');
      expect(container.querySelectorAll('svg')).toHaveLength(1);
      unmount();
    }
  });
});

describe('Tabs keyboard', () => {
  const tabs = [
    { id: 'p', label: '待处理', count: 3 },
    { id: 'a', label: '全部任务' },
    { id: 'g', label: '目标' },
  ];

  it('moves selection and focus with arrows, Home and End; only the selected tab is in the Tab order', () => {
    const onChange = vi.fn();
    function Host() {
      const [v, setV] = useState('p');
      return (
        <Tabs
          tabs={tabs}
          value={v}
          keys={false}
          onChange={(id) => {
            onChange(id);
            setV(id);
          }}
        />
      );
    }
    render(<Host />);
    const list = screen.getByRole('tablist');
    const [p, a, g] = screen.getAllByRole('tab');
    expect([p, a, g].map((t) => t?.tabIndex)).toEqual([0, -1, -1]);
    p?.focus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('a');
    expect(document.activeElement).toBe(a);
    expect(a?.getAttribute('aria-selected')).toBe('true');
    expect([p, a, g].map((t) => t?.tabIndex)).toEqual([-1, 0, -1]);
    fireEvent.keyDown(list, { key: 'End' });
    expect(document.activeElement).toBe(g);
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(p);
    fireEvent.keyDown(list, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('p');
  });

  it('writes the count as [n] and draws no keycaps when keys is off', () => {
    const { container } = render(<Tabs tabs={tabs} value="p" keys={false} />);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('待处理[3]');
    expect(container.querySelector('kbd')).toBeNull();
  });

  it('always shows Q before the first tab and E after the last', () => {
    render(<Tabs tabs={tabs} value="p" />);
    const list = screen.getByRole('tablist');
    expect(list.firstElementChild?.textContent).toBe('Q');
    expect(list.lastElementChild?.textContent).toBe('E');
    expect(list.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('SecHead', () => {
  it('diag is a plain heading with a status dot, no icon block', () => {
    const { container } = render(<SecHead variant="diag" title="进程" tone="failed" right="4 个 · 1 个不正常" />);
    const head = container.querySelector('[data-stub="SecHead"]');
    expect(head?.querySelector('svg')).toBeNull();
    expect(head?.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('failed');
    expect(screen.getByRole('heading', { name: '进程' })).toBeTruthy();
  });
});

describe('Empty', () => {
  it('is one line and one action', () => {
    const { container } = render(<Empty title="没有符合筛选的任务" desc="「只看失败」打开时只列出失败的运行" icon="tune" action={<Btn>清除筛选</Btn>} />);
    const lines = container.querySelectorAll('p, h1, h2, h3, h4');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toContain('没有符合筛选的任务');
    expect(lines[0]?.textContent).toContain('只列出失败的运行');
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});
