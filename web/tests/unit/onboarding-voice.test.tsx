// The first-run guide's 声音 under Breeze: what its download key asks agentd for, and the name it gives Breeze's model.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireVoiceModel, WireVoiceModels } from '../../src/domain/wire';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { pluginsOn, pluginsReset } from './plugins';

configure({ asyncUtilTimeout: 3000 });

const Q8: WireVoiceModel = { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 4.7, default: true, installed: false, current: false, source: null };

/** The library agentd holds; download, activate and cancel change it as breeze_models.py does. */
let lib: WireVoiceModels;
let calls: Array<[string, string, unknown]>;
/** Whether POST /voice/models/download starts no job whatever the library says. */
let startsNothing: boolean;

function install() {
  window.location.hash = '#/?demo=voice-breeze-none';
  window.agenticComplex = createFakeBridge({ surface: 'onboarding', still: true });
  const agentd = window.agenticComplex.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (!path.startsWith('/voice/models')) return real(method as 'GET', path, body);
    calls.push([method, path, body]);
    const id = (body as { id?: string } | undefined)?.id;
    const entry = lib.models.find((m) => m.id === id);
    // agentd downloads nothing for a model that is installed.
    if (path === '/voice/models/download' && entry && !entry.installed && !startsNothing)
      lib = { ...lib, job: { id: entry.id, source: 'huggingface', fraction: 0.42, bytes: Math.round(0.42 * entry.bytes), state: 'downloading', reason: null } };
    if (path === '/voice/models/activate') lib = { ...lib, current: id!, models: lib.models.map((m) => ({ ...m, current: m.id === id })) };
    return Promise.resolve({ status: 200, body: lib });
  }) as AgenticComplexBridge['agentd']['request']);
}

async function openVoiceStep() {
  const router = createRouter({ routeTree: createRootRoute({ component: OnboardingPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<RouterProvider router={router} />);
  await screen.findByRole('radiogroup', { name: '角色名册' });
  fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
  return waitFor(() => {
    const r = document.querySelector('[data-row="voiceModel"]') as HTMLElement;
    expect(r).toBeTruthy();
    return r;
  });
}

const posted = (path: string) => calls.filter((c) => c[1] === path).map((c) => [c[0], c[2]]);
/** Lets the guide's effects run their next turns. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 300)));

beforeEach(() => {
  calls = [];
  startsNothing = false;
  pluginsOn();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('the guide\'s 声音 under Breeze', () => {
  it('puts the downloaded default model to use with one press instead of downloading it again', async () => {
    lib = { models: [{ ...Q8, installed: true, source: 'huggingface@e4fae64' }], job: null, current: null };
    install();
    const row = await openVoiceStep();
    fireEvent.click(within(row).getByRole('button', { name: '下载' }));
    await waitFor(() => expect(posted('/voice/models/activate')).toEqual([['POST', { id: 'q8_0' }]]));
    await settle();
    expect(posted('/voice/models/download')).toEqual([]);
    expect(posted('/voice/models/activate')).toHaveLength(1);
  });

  it('sends a download that leaves nothing running once, and offers 下载 again', async () => {
    // The default model reads as not installed, yet agentd starts no job for it.
    lib = { models: [Q8], job: null, current: null };
    startsNothing = true;
    install();
    const row = await openVoiceStep();
    fireEvent.click(within(row).getByRole('button', { name: '下载' }));
    await waitFor(() => expect(posted('/voice/models/download')).toHaveLength(1));
    await settle();
    expect(posted('/voice/models/download')).toHaveLength(1);
    expect(within(row).getByRole('button', { name: '下载' })).toHaveProperty('disabled', false);
    fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    await waitFor(() => expect(document.querySelector('[data-page="onboarding"]')?.textContent).toContain('未下载语音模型'));
  });

  it('names Breeze\'s model the same way in the row\'s title, its progress bar and its lamp', async () => {
    lib = { models: [Q8], job: { id: 'q8_0', source: 'huggingface', fraction: 0.42, bytes: Math.round(0.42 * Q8.bytes), state: 'downloading', reason: null }, current: null };
    install();
    const row = await openVoiceStep();
    expect(within(row).getByText('语音模型')).toBeTruthy();
    await waitFor(() => expect(within(row).getByRole('meter').getAttribute('aria-label')).toBe('语音模型'));
    expect(row.textContent).not.toContain('底模');
    fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    await waitFor(() => expect(document.querySelector('[data-page="onboarding"]')?.getAttribute('data-step')).toBe('4'));
    const guide = document.querySelector('[data-page="onboarding"]') as HTMLElement;
    expect(guide.textContent).toContain('正在下载语音模型 42%');
    expect(guide.textContent).not.toContain('底模');
  });
});
