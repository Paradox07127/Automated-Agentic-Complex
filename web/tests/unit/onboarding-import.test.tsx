// First-run step 01: the roster switches her, 导入 brings in packages and the user's own models through the character page's import, and an empty
// library is skipped rather than finished.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge';
import type { ImportInspection } from '../../src/bridge/character';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { ToastHost } from '../../src/shell/toast';

function install() {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  const list = vi.fn(fake.character.list);
  const switchTo = vi.fn(fake.character.switchTo);
  const run = vi.spyOn(fake.character, 'import');
  window.agenticComplex = { ...fake, character: { ...fake.character, list, switchTo } };
  return { list, switchTo, run };
}

function mount() {
  const root = createRootRoute({ component: OnboardingPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<><ToastHost /><RouterProvider router={router} /></>);
}

const guide = () => document.querySelector('[data-page="onboarding"]') as HTMLElement;
const bar = () => within(screen.getByRole('group', { name: '首次设置操作' }));

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

describe('首次设置 · 01 角色', () => {
  it('a cell switches her through the bridge', async () => {
    const { switchTo } = install();
    mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    fireEvent.click(within(roster).getAllByRole('radio')[1] as HTMLElement);
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith('voice_a'));
    await waitFor(() => expect(within(roster).getByRole('radio', { name: /佩丽卡/ }).getAttribute('aria-checked')).toBe('true'));
  });

  it('导入 checks the picked packages, asks in the import window and reads the roster again after the install', async () => {
    const { list, run } = install();
    mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    fireEvent.click(within(roster).getByRole('button', { name: /导入/ }));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个文件$/ });
    const reads = list.mock.calls.length;
    expect(run).toHaveBeenCalledWith({ step: 'inspect', folder: false }, undefined);
    fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ }));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ step: 'start', items: expect.any(Array) as unknown }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the import cell shows it waits for the shell\'s picker at once, and a second press opens no second one', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    let open: (r: ImportInspection) => void = () => {};
    const run = vi.fn(() => new Promise<ImportInspection>((r) => (open = r)));
    window.agenticComplex = { ...fake, character: { ...fake.character, import: run as unknown as AgenticComplexBridge['character']['import'] } };
    mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    const cell = within(roster).getByRole('button', { name: /导入/ });
    expect(cell.getAttribute('aria-busy')).toBeNull();
    fireEvent.click(cell);
    expect(cell.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(cell);
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => open({ ok: false, reason: 'cancelled', detail: '' }));
    expect(cell.getAttribute('aria-busy')).toBeNull();
  });

  it('picks the character an import adds and scrolls her card into sight', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    const run = vi.spyOn(fake.character, 'import');
    const list = async () => {
      const all = await fake.character.list();
      const installed = run.mock.calls.some(([r]) => (r as { step: string }).step === 'start');
      return installed ? [...all, { ...all[0]!, id: 'aurora', name: '示例丁', en: '', active: !all.some((c) => c.active) }] : all;
    };
    const switchTo = vi.fn(fake.character.switchTo);
    const into = vi.fn();
    Element.prototype.scrollIntoView = into;
    window.agenticComplex = { ...fake, character: { ...fake.character, list, switchTo } };
    mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    fireEvent.click(within(roster).getByRole('button', { name: /导入/ }));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个文件$/ });
    fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ }));
    await waitFor(() => expect(within(roster).getByRole('radio', { name: /示例丁/ }).getAttribute('aria-checked')).toBe('true'));
    expect(switchTo).toHaveBeenCalledWith('aurora');
    await waitFor(() => expect(into.mock.contexts).toContain(within(roster).getByRole('radio', { name: /示例丁/ })));
  });

  it('makes a character of the user\'s own model and picks her', async () => {
    window.location.hash = '#/onboarding?still=1&imp=vrm';
    const { run, switchTo } = install();
    mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    await waitFor(() => expect(within(roster).getAllByRole('radio')).toHaveLength(3));
    fireEvent.click(within(roster).getByRole('button', { name: /导入/ }));
    const dialog = await screen.findByRole('dialog', { name: /^导入/ });
    fireEvent.click(within(dialog).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith('model1'));
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ step: 'start', as: 'model' }));
    // The guide's window may not show her on the desktop or open another page: its result has no key that would.
    const made = await screen.findByRole('dialog');
    expect(within(made).getAllByRole('button').map((b) => b.textContent)).not.toContain('显示');
  });

  it('leaves motions, dances and appearances to the character page', async () => {
    window.location.hash = '#/onboarding?still=1&imp=motion';
    const { run } = install();
    mount();
    const roster = await screen.findByRole('radiogroup', { name: '角色名册' });
    fireEvent.click(within(roster).getByRole('button', { name: /导入/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('[data-file] p')?.textContent).toBe('动作、舞蹈和外观稍后在「角色」页导入');
    fireEvent.click(within(dialog).getByRole('button', { name: '导入' }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('reads the roster again when the desktop reports a character imported in another window', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    const all = await fake.character.list();
    let none = true;
    let push: (s: DesktopState) => void = () => {};
    const state = { hidden: false, plugins: [], hotkeys: {}, character: null, characters: [] } as unknown as DesktopState;
    window.agenticComplex = {
      ...fake,
      character: { ...fake.character, list: async () => (none ? [] : all) },
      desktop: { ...fake.desktop, onState: (cb) => ((push = cb), cb(state), () => {}) },
    };
    mount();
    await within(document.body).findByText(/^尚未导入角色/);
    none = false;
    act(() => push({ ...state, character: { id: 'si', name: '祀' }, characters: [{ id: 'si', name: '祀' }] }));
    await screen.findByRole('radiogroup', { name: '角色名册' });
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
    mount();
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
});

describe('首次设置 · 角色库为空', () => {
  function installEmpty() {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    window.agenticComplex = { ...fake, character: { ...fake.character, list: async () => [] } };
  }

  it('says there is no character yet, and the one 下一步 goes on without one', async () => {
    installEmpty();
    mount();
    await within(document.body).findByText('尚未导入角色。先导入一个角色包（.acchar 文件），角色就会出现在桌面上，之后才能导入自己的模型；也可以先跳过，稍后在「角色」页导入。');
    expect(bar().getAllByRole('button')).toEqual([bar().getByRole('button', { name: '跳过引导' }), bar().getByRole('button', { name: '下一步' })]);
    fireEvent.click(bar().getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(guide().getAttribute('data-step')).toBe('2'));
  });

  it('导入 on 完成 opens the import there instead of turning back to 角色', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    const run = vi.spyOn(fake.character, 'import');
    window.agenticComplex = { ...fake, character: { ...fake.character, list: async () => [] } };
    mount();
    await within(document.body).findByText(/^尚未导入角色/);
    for (const n of ['2', '3', '4']) {
      fireEvent.click(bar().getByRole('button', { name: '下一步' }));
      await waitFor(() => expect(guide().getAttribute('data-step')).toBe(n));
    }
    fireEvent.click(within(guide()).getByRole('button', { name: '导入' }));
    await screen.findByRole('dialog', { name: /^导入 \d+ 个文件$/ });
    expect(run).toHaveBeenCalledWith({ step: 'inspect', folder: false }, undefined);
    expect(guide().getAttribute('data-step')).toBe('4');
  });
});
