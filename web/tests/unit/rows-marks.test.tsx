// Shared rows, heads and marks: the settings row hands its description to a foot line inside SRowFootScope and keeps it in
// the row outside one; the panel head, number block and foot bar; the capsule tag hues Pill and StatusTag share.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { KV, Pill, Row, SecHead, SRow, SRowFoot, SRowFootScope, StatusTag } from '../../src/ui';
import { FootBar, NumBlock, PanelHead } from '../../src/ui/game';

afterEach(cleanup);

const row = (name: string) => screen.getByRole('group', { name });
const foot = () => document.querySelector('[data-stub="SRowFoot"]') as HTMLElement;

describe('SRow description', () => {
  it('stays in the row outside a foot scope', () => {
    render(<SRow id="observe" title="观察电脑上的活动" desc="总开关" control="开" />);
    const r = row('观察电脑上的活动');
    expect(r.hasAttribute('data-foot')).toBe(false);
    const desc = within(r).getByText('总开关');
    expect(r.getAttribute('aria-describedby')).toBe(desc.id);
    fireEvent.mouseEnter(r);
    expect(foot()).toBeNull();
  });

  it('goes to the foot line on hover and focus inside a scope, back to the selected row after', () => {
    render(
      <SRowFootScope>
        <SRow id="a" title="画质总档" desc="越高越费电" control={<button type="button">改</button>} />
        <SRow id="b" title="角色大小" desc="只影响桌面上的她" selected control="100%" />
        <SRowFoot />
      </SRowFootScope>,
    );
    const a = row('画质总档');
    expect(a.hasAttribute('data-foot')).toBe(true);
    // The row keeps its description for screen readers.
    expect(a.getAttribute('aria-describedby')).toBe(within(a).getByText('越高越费电').id);
    // At rest the foot shows the selected row.
    expect(foot().textContent).toBe('角色大小只影响桌面上的她');
    fireEvent.mouseEnter(a);
    expect(foot().textContent).toBe('画质总档越高越费电');
    fireEvent.mouseLeave(a);
    expect(foot().textContent).toBe('角色大小只影响桌面上的她');
    act(() => within(a).getByRole('button', { name: '改' }).focus());
    expect(foot().textContent).toBe('画质总档越高越费电');
    act(() => (document.activeElement as HTMLElement).blur());
    expect(foot().textContent).toBe('角色大小只影响桌面上的她');
  });

  it('shows the foot empty when no row is pointed at or selected', () => {
    render(
      <SRowFootScope>
        <SRow id="a" title="画质总档" desc="越高越费电" control="高" />
        <SRowFoot />
      </SRowFootScope>,
    );
    expect(foot().textContent).toBe('');
  });

  it('keeps a declared subtitle in the row in both modes', () => {
    render(
      <>
        <SRow id="a" title="主动程度" subtitle="多久主动开口一次" control="适中" />
        <SRowFootScope>
          <SRow id="b" title="开口说话" subtitle="说话时动嘴" desc="关掉后只出字幕" control="开" />
        </SRowFootScope>
      </>,
    );
    expect(within(row('主动程度')).getByText('多久主动开口一次')).toBeTruthy();
    expect(within(row('开口说话')).getByText('说话时动嘴')).toBeTruthy();
  });

  it('marks the selected row', () => {
    render(<SRow id="a" title="画质总档" selected control="高" />);
    expect(row('画质总档').hasAttribute('data-sel')).toBe(true);
  });
});

describe('PanelHead, NumBlock, FootBar', () => {
  it('PanelHead: a heading, its count block and the right slot', () => {
    render(<PanelHead title="今天做的事" count={12} right={<button type="button">全部</button>} />);
    const head = document.querySelector('[data-stub="PanelHead"]') as HTMLElement;
    expect(screen.getByRole('heading', { name: '今天做的事' })).toBeTruthy();
    expect(within(head).getByText('12')).toBeTruthy();
    expect(within(head).getByRole('button', { name: '全部' })).toBeTruthy();
  });

  it('NumBlock: label, number with unit, the extra line, warn and the corner badge', () => {
    render(<NumBlock label="专注时长" value="5.2" unit="小时" note="比昨天多 40 分钟" warn badge={<i>NEW</i>} />);
    const block = document.querySelector('[data-stub="NumBlock"]') as HTMLElement;
    expect(block.hasAttribute('data-warn')).toBe(true);
    expect(block.textContent).toBe('专注时长5.2小时比昨天多 40 分钟NEW');
  });

  it('FootBar: a named group with the hint at the left and the actions at the right', () => {
    render(<FootBar label="操作" hint="选中 3 个" actions={<button type="button">删除</button>} />);
    const bar = screen.getByRole('group', { name: '操作' });
    expect(bar.getAttribute('data-stub')).toBe('FootBar');
    expect(within(bar).getByText('选中 3 个')).toBeTruthy();
    expect(within(bar).getByRole('button', { name: '删除' })).toBeTruthy();
  });
});

describe('row and mark looks', () => {
  it('Row: the state categories and the track mark', () => {
    render(
      <>
        <Row title="等你" category="yours" />
        <Row title="她在做" category="doing" track="追踪中" />
        <Row title="定时" category="timed" />
      </>,
    );
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('data-category'))).toEqual(['yours', 'doing', 'timed']);
    expect(within(screen.getByRole('button', { name: /她在做/ })).getByRole('img', { name: '追踪中' })).toBeTruthy();
  });

  it('SecHead: the yellow, white and ink hues', () => {
    render(
      <>
        <SecHead title="画质" hue="yellow" />
        <SecHead title="其他" />
        <SecHead title="档案" hue="ink" />
      </>,
    );
    expect([...document.querySelectorAll('[data-stub="SecHead"]')].map((e) => e.getAttribute('data-hue'))).toEqual(['yellow', 'white', 'ink']);
  });

  it('KV: the row look puts each value in a capsule', () => {
    render(<KV look="row" items={[{ key: '称呼你', value: '管理员' }]} />);
    const kv = document.querySelector('[data-stub="KV"]') as HTMLElement;
    expect(kv.getAttribute('data-look')).toBe('row');
    expect(screen.getByText('管理员').closest('dd')).toBeTruthy();
  });

  it('Pill and StatusTag draw from the same five capsule hues', () => {
    render(
      <>
        <Pill tone="attention">待处理</Pill>
        <Pill tone="info">进行中</Pill>
        <Pill>角色任务</Pill>
        <Pill tone="danger">失败</Pill>
        <Pill tone="warn">响应慢</Pill>
        <StatusTag state="awaiting_approval" />
        <StatusTag state="running" />
        <StatusTag state="queued" />
        <StatusTag state="failed" />
        <StatusTag state="warning" />
      </>,
    );
    const hues = (stub: string) => [...document.querySelectorAll(`[data-stub="${stub}"]`)].map((e) => e.getAttribute('data-hue'));
    expect(hues('Pill')).toEqual(['yellow', 'blue', 'grey', 'red', 'orange']);
    expect(hues('StatusTag')).toEqual(['yellow', 'blue', 'grey', 'red', 'orange']);
  });
});
