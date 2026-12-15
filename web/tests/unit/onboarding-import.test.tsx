// First-run step 角色: the roster switches her, 导入 adds packages through the character page's check and install, and an empty
// library is skipped rather than finished.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { ToastHost } from '../../src/shell/toast';

function install() {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  const list = vi.fn(fake.character.list);
  const switchTo = vi.fn(fake.character.switchTo);
  const importPackage = vi.spyOn(fake.character, 'importPackage');
  window.agenticComplex = { ...fake, character: { ...fake.character, list, switchTo } };
  return { list, switchTo, importPackage };
}

/** The guide on 角色. */
async function mount() {
  const root = createRootRoute({ component: OnboardingPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<><ToastHost /><RouterProvider router={router} /></>);
  fireEvent.click(await screen.findByRole('tab', { name: '02 角色' }));
}

const guide = () => document.querySelector('[data-page="onboarding"]') as HTMLElement;
const bar = () => within(screen.getByRole('group', { name: '首次设置操作' }));

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('首次设置 · 角色', () => {
  it('shows a cell per installed character with the current one checked, and whether she is on the desktop', async () => {
    install();
    await mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    const cells = within(roster).getAllByRole('radio');
    expect(cells.map((c) => c.textContent?.replace(/[A-Z_ ]+|✓/g, ''))).toEqual(['示例乙', '示例甲', '示例丙']);
    expect(cells.map((c) => c.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(within(roster).getByRole('button', { name: /导入/ })).toBeTruthy();
    const desk = screen.getByRole('group', { name: '已选择 示例乙' });
    expect(desk.textContent).toContain('包含角色声线');
  });

  it('a cell switches her through the bridge', async () => {
    const { switchTo } = install();
    await mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    fireEvent.click(within(roster).getAllByRole('radio')[1] as HTMLElement);
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith('voice_a'));
    await screen.findByRole('group', { name: '已选择 示例甲' });
  });

  it('导入 checks the picked packages, asks in the relation dialog and reads the roster again after the install', async () => {
    const { list, importPackage } = install();
    await mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    const reads = list.mock.calls.length;
    fireEvent.click(within(roster).getByRole('button', { name: /导入/ }));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    expect(importPackage).toHaveBeenCalledWith({ step: 'check', folder: false });
    fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ }));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    expect(importPackage).toHaveBeenLastCalledWith(expect.objectContaining({ step: 'install' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('首次设置 · 导入进度', () => {
  type Running = Awaited<ReturnType<AgenticComplexBridge['character']['importState']>>;
  const running = (stage: Running['stage'], fraction: number): Running => ({ running: true, kind: 'package', title: 'jsspsi', stage, fraction });

  it('shows the running package import under the roster, follows its pushes and holds 导入 until it ends', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    let push: (s: Running) => void = () => {};
    window.agenticComplex = {
      ...fake,
      character: { ...fake.character, importState: async () => running('validate', 0.35), onImport: (cb) => { push = cb; return () => {}; } },
    };
    await mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    const progress = await screen.findByRole('status', { name: '导入进度' });
    expect(progress.textContent).toContain('jsspsi');
    expect(progress.textContent).toContain('校验');
    expect(progress.textContent).toContain('35');
    expect(within(roster).getByRole('button', { name: /导入/ })).toHaveProperty('disabled', true);
    push(running('write', 0.6));
    await waitFor(() => expect(screen.getByRole('status', { name: '导入进度' }).textContent).toContain('写入角色包'));
    push({ running: false, kind: null, title: null, stage: null, fraction: 0 });
    await waitFor(() => expect(screen.queryByRole('status', { name: '导入进度' })).toBeNull());
    expect(within(roster).getByRole('button', { name: /导入/ })).toHaveProperty('disabled', false);
  });

  it('shows nothing for a motion import', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    window.agenticComplex = { ...fake, character: { ...fake.character, importState: async () => ({ ...running('read', 0.2), kind: 'motion' }) } };
    await mount();
    await screen.findByRole('radiogroup', { name: '角色名册' });
    expect(screen.queryByRole('status', { name: '导入进度' })).toBeNull();
  });
});

describe('首次设置 · 角色库为空', () => {
  function installEmpty() {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    window.agenticComplex = { ...fake, character: { ...fake.character, list: async () => [] } };
  }

  it('says there is no character yet, and the one 下一步 goes on without one', async () => {
    installEmpty();
    await mount();
    await within(document.body).findByText('还没有角色。导入一个角色包，角色就会出现在桌面上。');
    expect(bar().getAllByRole('button')).toEqual([bar().getByRole('button', { name: /上一步/ }), bar().getByRole('button', { name: '下一步' })]);
    fireEvent.click(bar().getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(guide().getAttribute('data-step')).toBe('3'));
  });

  it('完成 says no character is chosen', async () => {
    installEmpty();
    await mount();
    await within(document.body).findByText(/还没有角色。/);
    fireEvent.click(screen.getByRole('tab', { name: '05 完成' }));
    await waitFor(() => expect(guide().getAttribute('data-step')).toBe('5'));
    expect(guide().textContent).toContain('配置完成');
    expect(guide().textContent).toContain('未选择角色');
  });
});
