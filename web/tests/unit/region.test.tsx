import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import { ErrBar, PageIssues, Region, type RegionSource } from '../../src/ui';
import skel from '../../src/ui/Skel.module.css';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const AT = new Date(2026, 9, 29, 14, 31).getTime();
const ROWS = ['新对话', '整理周报'];
const list = (d: string[]) => (
  <ul>
    {d.map((r) => (
      <li key={r}>{r}</li>
    ))}
  </ul>
);
const region = (container: HTMLElement) => container.querySelector('[data-stub="Region"]') as HTMLElement;
const failed = (data: string[] | undefined): RegionSource<string[]> => ({ status: 'error', data, error: new Error('后台没有响应'), dataUpdatedAt: data ? AT : 0 });

describe('Region: a slow read and a failed read, with and without data', () => {
  it('读得慢: after 8 s the head reads 仍在读取 · 已等 N 秒 · 重试 and keeps counting', () => {
    vi.useFakeTimers();
    const refetch = vi.fn();
    const { container } = render(
      <Region q={{ status: 'pending', data: undefined, isFetching: true, refetch }} what="会话" reserve={{ height: 120 }}>
        {list}
      </Region>,
    );
    act(() => vi.advanceTimersByTime(8000));
    expect(region(container).dataset.state).toBe('slow');
    expect(screen.getByRole('status').textContent).toBe('仍在读取 │ 已等待 8 秒 │ 重试');
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByRole('status').textContent).toContain('已等待 12 秒');
    expect(region(container).style.minHeight).toBe('120px');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('读得慢: the skeleton\'s band sweeps while loading and stands still once the head counts the wait', () => {
    vi.useFakeTimers();
    // Skel's own rules, under the class names the test build gives them.
    const css = readFileSync(join(process.cwd(), 'src/ui/Skel.module.css'), 'utf8')
      .replace(/\.(bar|block|face)\b/g, (_, k: 'bar' | 'block' | 'face') => `.${skel[k]}`)
      .replace(/:global\(([^)]*)\)/g, '$1');
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    const animation = (el: Element) =>
      [...sheet.sheet!.cssRules].filter((r): r is CSSStyleRule => r instanceof CSSStyleRule && el.matches(r.selectorText) && r.style.getPropertyValue('animation') !== '').map((r) => r.style.getPropertyValue('animation')).at(-1);
    try {
      const { container } = render(
        <Region q={{ status: 'pending', data: undefined, isFetching: true }} what="会话" reserve={{ height: 120 }}>
          {list}
        </Region>,
      );
      act(() => vi.advanceTimersByTime(300));
      const block = () => container.querySelector(`.${skel.block}`)!;
      expect(animation(block())).toContain('sk-sweep');
      act(() => vi.advanceTimersByTime(7700));
      expect(region(container).dataset.state).toBe('slow');
      expect(animation(block())).toBe('none');
    } finally {
      sheet.remove();
    }
  });

  it('出错，有旧数据, inside PageIssues: one ErrBar at the top for the same reason, sections only show the tag', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: AT + 60_000 });
    const { container } = render(
      <PageIssues>
        <Region q={failed(ROWS)} what="会话">
          {list}
        </Region>
        <Region q={failed(['a'])} what="任务">
          {list}
        </Region>
      </PageIssues>,
    );
    const bars = screen.getAllByRole('alert');
    expect(bars).toHaveLength(1);
    expect(bars[0]?.textContent).toContain('读取会话、任务失败：后台没有响应');
    expect(bars[0]?.textContent).toContain('以下为 14:31 的缓存数据');
    // The banner carries 14:31 once; the sections do not repeat it.
    expect(container.querySelectorAll('[data-stub="Region"] [role="status"]')).toHaveLength(0);
  });

  it('出错，没有数据: keeps the reserved height and writes 没有读到<what>：原因 · 重试', () => {
    const refetch = vi.fn();
    const { container } = render(
      <Region q={{ ...failed(undefined), refetch }} what="会话" reserve={{ height: 180 }}>
        {list}
      </Region>,
    );
    expect(region(container).dataset.state).toBe('failed');
    expect(region(container).style.minHeight).toBe('180px');
    expect(screen.getByRole('alert').textContent).toBe('无法读取会话：后台没有响应 │ 重试');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('出错，没有数据: says an agentd failure in the page language, not its English detail or code', () => {
    const offline = new AgentdCallError(0, 'offline', 'agentd is unreachable', null, 'agentd is unreachable');
    const { rerender } = render(
      <Region q={{ status: 'error', data: undefined, error: offline }} what="日报">
        {list}
      </Region>,
    );
    expect(screen.getByRole('alert').textContent).toBe('无法读取日报：后台服务未运行');
    rerender(
      <Region q={{ status: 'error', data: undefined, error: new AgentdCallError(500, 'http_500', undefined, null, 'HTTP 500') }} what="日报">
        {list}
      </Region>,
    );
    expect(screen.getByRole('alert').textContent).not.toContain('HTTP 500');
  });
});

describe('ErrBar', () => {
  it('names the day of cached data from before today', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 30, 8, 5) });
    render(<ErrBar message="后台服务未运行" staleAt={new Date(2026, 9, 29, 23, 50).getTime()} />);
    expect(screen.getByRole('alert').textContent).toContain('以下为 10月29日 23:50 的缓存数据');
    cleanup();
    render(<ErrBar message="后台服务未运行" staleAt={new Date(2026, 9, 30, 7, 50).getTime()} />);
    expect(screen.getByRole('alert').textContent).toContain('以下为 07:50 的缓存数据');
  });
});
