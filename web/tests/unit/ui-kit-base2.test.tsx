// Base kit additions: the capsule text area, Row's ref, selection hook and imported category, the fold label that gives way
// to its right slot, SRow's subtitle tone and dark plate, KV in two columns, the modified mark on a filter chip, the green
// pill, the bare count, the value chip, the window radius and heat scale, the confirm's alarm, and the runtime read that
// stays off while its feature is off.
import type { ReactNode } from 'react';
import { createRef } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { useRuntimePublic } from '../../src/data/runtime';
import tokens from '../../src/design/tokens.json';
import { useFeedback } from '../../src/shell/feedback';
import { FilterChips, Fold, KV, Pill, Row, SecHead, SRow, TextArea, ValueChip } from '../../src/ui';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TextArea capsule look', () => {
  it('marks the field with the capsule look and the key shadow layer', () => {
    render(<TextArea label="消息" value="" look="capsule" autoGrow />);
    const field = screen.getByRole('textbox', { name: '消息' }).closest('[data-stub="TextArea"]') as HTMLElement;
    expect(field.dataset.look).toBe('capsule');
    expect(field.querySelector('[data-depth]')).not.toBeNull();
  });
});

describe('Row', () => {
  it('hands its root to a ref, so a page can scroll the selected row into view', () => {
    const ref = createRef<HTMLDivElement>();
    render(<Row ref={ref} title="整理本周提交周报" selected />);
    expect(ref.current).toBe(screen.getByRole('button', { name: '整理本周提交周报' }));
  });

  it('gives the selected row lit strip a data-g hook, and none at rest', () => {
    const { rerender } = render(<Row title="汇总 10 月开销表" />);
    const r = screen.getByRole('button', { name: '汇总 10 月开销表' });
    expect(r.querySelector('[data-g]')).toBeNull();
    rerender(<Row title="汇总 10 月开销表" selected />);
    expect(r.querySelector('[data-g="line"]')).not.toBeNull();
  });

  it('takes the imported category', () => {
    render(<Row title="导入的动作包" category="imported" />);
    expect(screen.getByRole('button', { name: '导入的动作包' }).dataset.category).toBe('imported');
  });
});

describe('Fold row label beside a right slot', () => {
  it('carries its full text as a title when a right slot shares the line', () => {
    render(
      <Fold label="一个非常非常长的分组名字会被截短" rows={6} right="只存本机">
        <span>1</span>
      </Fold>,
    );
    const label = screen.getByText('一个非常非常长的分组名字会被截短');
    expect(label.title).toBe('一个非常非常长的分组名字会被截短');
    expect(label.closest('[data-stub="Fold"]')?.hasAttribute('data-right')).toBe(true);
  });

  it('keeps no title without a right slot', () => {
    render(
      <Fold label="做完了" rows={6}>
        <span>1</span>
      </Fold>,
    );
    expect(screen.getByText('做完了').title).toBe('');
  });
});

describe('Fold info', () => {
  it.each(['row', 'head'] as const)('shows an ⓘ beside the %s toggle that does not open or close it', (variant) => {
    render(
      <Fold variant={variant} label="语音模型" info="内存是估计值" rows={6}>
        <span>1</span>
      </Fold>,
    );
    const toggle = screen.getByRole('button', { name: /^语音模型/ });
    const tip = screen.getByRole('button', { name: '说明' });
    expect(toggle.contains(tip)).toBe(false);
    fireEvent.click(tip);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('1')).toBeNull();
    fireEvent.focus(tip);
    expect(screen.getByRole('tooltip').textContent).toBe('内存是估计值');
  });

  it('shows the ⓘ on a flat fold too', () => {
    render(
      <Fold label="提醒" info="内存是估计值" rows={2}>
        <span>1</span>
      </Fold>,
    );
    expect(screen.getByRole('button', { name: '说明' })).not.toBeNull();
  });
});

describe('SRow', () => {
  it('tones the subtitle and keeps the same line when the tone changes', () => {
    const { rerender } = render(<SRow id="del" title="窗口文字" subtitle="关掉会删除已收集内容" control="开" />);
    const st = screen.getByText('关掉会删除已收集内容');
    expect(st.dataset.tone).toBeUndefined();
    rerender(<SRow id="del" title="窗口文字" subtitle="关掉会删除已收集内容" subtitleTone="danger" control="关" />);
    expect(screen.getByText('关掉会删除已收集内容')).toBe(st);
    expect(st.dataset.tone).toBe('danger');
    rerender(<SRow id="del" title="窗口文字" subtitle="关掉会删除已收集内容" subtitleTone="warn" control="关" />);
    expect(st.dataset.tone).toBe('warn');
  });

  it('draws the dark plate in any theme with tone dark', () => {
    render(<SRow id="act" title="挥手" tone="dark" control="开" />);
    expect(screen.getByRole('group', { name: '挥手' }).dataset.theme).toBe('dark');
  });

  it('names the whole title and a text subtitle on hover, since both cut off with an ellipsis', () => {
    render(<SRow id="web" title="Webページ本文の読み取りを許可" subtitle="关掉会删除已收集内容" control="开" />);
    expect(screen.getByText('Webページ本文の読み取りを許可').title).toBe('Webページ本文の読み取りを許可');
    expect(screen.getByText('关掉会删除已收集内容').title).toBe('关掉会删除已收集内容');
  });

  it('leaves the hover to the disabled reason on a disabled row', () => {
    render(<SRow id="shot" title="附上截图" disabled disabledReason="屏幕录制未允许" control="开" />);
    expect(screen.getByText('附上截图').title).toBe('');
    expect(screen.getByRole('group', { name: '附上截图' }).title).toBe('屏幕录制未允许');
  });
});

describe('KV columns', () => {
  it('lays two columns when asked, one by default', () => {
    const items = [
      { key: '作者', value: '管理员' },
      { key: '版本', value: '1.2' },
    ];
    const { rerender, container } = render(<KV items={items} />);
    const dl = container.querySelector('dl') as HTMLElement;
    expect(dl.dataset.columns).toBeUndefined();
    rerender(<KV items={items} look="row" columns={2} />);
    expect(dl.dataset.columns).toBe('2');
  });
});

describe('FilterChips modified mark', () => {
  it('puts a named mark on the chips that carry one', () => {
    render(
      <FilterChips
        label="类别"
        value={['all']}
        options={[
          { value: 'all', label: '全部' },
          { value: 'hair', label: '发型', modified: '已改动' },
        ]}
      />,
    );
    const hair = screen.getByRole('button', { name: /发型/ });
    expect(within(hair).getByRole('img', { name: '已改动' })).toBeTruthy();
    expect(within(screen.getByRole('button', { name: '全部' })).queryByRole('img')).toBeNull();
  });
});

describe('Pill made', () => {
  it('is the green capsule', () => {
    render(<Pill tone="made">她做的</Pill>);
    expect(screen.getByText('她做的').dataset.hue).toBe('green');
  });
});

describe('SecHead count style', () => {
  it('drops the brackets with countStyle plain', () => {
    const { container, rerender } = render(<SecHead title="动作" count={12} />);
    expect(container.textContent).toContain('[12]');
    rerender(<SecHead title="动作" count={12} countStyle="plain" />);
    expect(container.textContent).not.toContain('[');
    expect(container.textContent).toContain('12');
  });

  it('writes the panel head’s count without brackets and leaves out the end ticks', () => {
    const { container } = render(<SecHead variant="panel" title="所有角色共用" count={5} />);
    expect(container.textContent).toBe('所有角色共用5');
    expect(container.querySelectorAll('[data-stub="SecHead"] > i')).toHaveLength(1);
  });
});

describe('ValueChip', () => {
  it('is one button reading its value and note', () => {
    const onClick = vi.fn();
    render(<ValueChip value="交给我吧。" note="接下任务时" onClick={onClick} />);
    const b = screen.getByRole('button', { name: /交给我吧。.*接下任务时/ });
    fireEvent.click(b);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('reports whether its editor is open', () => {
    render(<ValueChip value="……嗯，我在。" expanded />);
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('true');
  });
});

describe('tokens', () => {
  it('has a 12 px window radius', () => {
    expect((tokens.radius as Record<string, string>)['r-window']).toBe('12px');
  });

  it('has five heat steps in both themes, the top one the accent', () => {
    for (const theme of ['dark', 'light'] as const) {
      const c = tokens.color[theme] as Record<string, string>;
      for (let i = 0; i < 5; i++) expect(c[`heat-${i}`], `${theme} heat-${i}`).toBeTruthy();
      expect(c['heat-4']).toBe('var(--ef-accent)');
    }
  });
});

describe('confirm alarm', () => {
  it('passes the alarm strip to the dialog', () => {
    function Host() {
      const { ask, node } = useFeedback();
      return (
        <>
          <button type="button" onClick={() => ask({ title: '卸载这个角色？', alarm: '卸载后本机的记忆会一起删掉', danger: true, confirmLabel: '卸载', onConfirm: () => {} })}>
            ask
          </button>
          {node}
        </>
      );
    }
    render(<Host />);
    act(() => screen.getByText('ask').click());
    const alarm = document.querySelector('[data-part="alarm"]') as HTMLElement;
    expect(alarm.textContent).toBe('卸载后本机的记忆会一起删掉');
  });
});

describe('useRuntimePublic enabled', () => {
  it('sends no request while disabled', async () => {
    const bridge = getBridge();
    const spy = vi.spyOn(bridge.agentd, 'request');
    const qc = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useRuntimePublic({ enabled: false }), { wrapper });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(spy).not.toHaveBeenCalled();
    expect(hook.result.current.fetchStatus).toBe('idle');
  });
});
