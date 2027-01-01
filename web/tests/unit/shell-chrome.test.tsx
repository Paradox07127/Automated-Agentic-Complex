import { useState, type ReactNode } from 'react';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Panel } from '../../src/pages/character/Panel';
import { CommandBar } from '../../src/shell/CommandBar';
import { HeaderSlotContext, PageHeaderSlot } from '../../src/shell/headerSlot';
import { pageTitle } from '../../src/shell/nav';
import type { RouteId } from '../../../protocol/ui-bridge/pages.mts';
import { useVisibleRoutes } from '../../src/shell/registry';
import { Tabs, TimeField } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';
import { mountPage } from './mountPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** The shell's slots around the command bar, as Layout wires them; `page` fills them through PageHeaderSlot. */
function Shell({ activeId, page }: { activeId: RouteId; page?: ReactNode }) {
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [right, setRight] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  return (
    <HeaderSlotContext.Provider value={{ tabs, right, action, bottom }}>
      <CommandBar routes={useVisibleRoutes()} activeId={activeId} title={pageTitle(activeId)} tabsRef={setTabs} rightRef={setRight} actionRef={setAction} onSearch={() => {}} />
      <div ref={setBottom} data-shell="bottom-bar" data-slot="bottom" />
      {page}
    </HeaderSlotContext.Provider>
  );
}

async function mountCommandBar(activeId: RouteId, page?: () => ReactNode) {
  const ui = mountPage(() => <Shell activeId={activeId} page={page?.()} />, '/');
  return { ...ui, nav: await screen.findByRole('navigation', { name: '主导航' }) };
}

describe('CommandBar', () => {
  beforeEach(() => stubMatchMedia());
  afterEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  it('closes the open page list on Esc before Esc leaves the page', async () => {
    const { nav } = await mountCommandBar('tasks');
    fireEvent.click(within(nav).getByRole('button', { name: '任务' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(window.location.hash).toBe('');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });

  it('keeps the page on Esc in a time field with nothing being set', async () => {
    await mountCommandBar('features', () => <TimeField label="结束" value={7 * 60} onChange={() => {}} />);
    const h = screen.getByRole('spinbutton', { name: '结束 时' });
    h.focus();
    fireEvent.keyDown(h, { key: 'Escape' });
    expect(window.location.hash).toBe('');
  });

  it('stops Q and E at either end of the first-time setup steps instead of jumping to the other end', async () => {
    const onChange = vi.fn();
    const steps = ['角色', '对话', '声音', '完成'].map((label, i) => ({ id: String(i + 1), label, icon: 'user' as const }));
    const guide = (value: string) => () => <PageHeaderSlot tabs={<Tabs variant="steps" value={value} onChange={onChange} tabs={steps} />} />;
    await mountCommandBar('onboarding', guide('1'));
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onChange).toHaveBeenLastCalledWith('2');
    cleanup();
    onChange.mockClear();
    await mountCommandBar('onboarding', guide('4'));
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(onChange).toHaveBeenLastCalledWith('3');
  });

  const barTabs = (onChange: (id: string) => void, field?: ReactNode) => () => (
    <>
      <PageHeaderSlot tabs={<Tabs value="2" onChange={onChange} tabs={['一', '二', '三'].map((label, i) => ({ id: String(i + 1), label, icon: 'check' as const }))} />} />
      {field}
    </>
  );

  it("steps through the tabs of a character's panel, which are not in the bar, and leaves them alone while a field is typed into", async () => {
    const onTab = vi.fn();
    const tabs = ['动作库', '开关', '表情'].map((label, i) => ({ id: String(i + 1), label, icon: 'check' as const }));
    await mountCommandBar('character', () => (
      <>
        {/* So does the panel of a page that leaves, until its clip ends. */}
        <div data-page-exit="character"><Panel tabs={tabs} value="1" onTab={() => onTab('leaving')}>{null}</Panel></div>
        {/* The list of 舞蹈 stays, hidden, while another panel is open. */}
        <div hidden><Panel tabs={tabs} value="1" onTab={() => onTab('hidden')}>{null}</Panel></div>
        <Panel tabs={tabs} value="2" onTab={onTab}><input aria-label="搜索" /></Panel>
      </>
    ));
    fireEvent.keyDown(document.body, { key: 'e' });
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(onTab.mock.calls).toEqual([['3'], ['1']]);
    const field = screen.getByRole('textbox', { name: '搜索' });
    field.focus();
    fireEvent.keyDown(field, { key: 'e' });
    expect(onTab).toHaveBeenCalledTimes(2);
  });

  it('leaves the tab alone when Q or E is typed into a field', async () => {
    const onChange = vi.fn();
    await mountCommandBar('tasks', barTabs(onChange, <input aria-label="搜索" />));
    const field = screen.getByRole('textbox', { name: '搜索' });
    field.focus();
    fireEvent.keyDown(field, { key: 'q' });
    fireEvent.keyDown(field, { key: 'e' });
    expect(onChange).not.toHaveBeenCalled();
    field.blur();
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onChange).toHaveBeenLastCalledWith('3');
  });
});
