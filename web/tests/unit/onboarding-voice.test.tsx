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

async function openVoiceStep(installed: boolean) {
  const model = installed ? { ...Q8, installed: true, source: 'huggingface@e4fae64' } : Q8;
  let lib: WireVoiceModels = { models: [model], job: null, current: null };
  const calls: Array<[string, string, unknown]> = [];
  const posted = (path: string) => calls.filter((c) => c[1] === path).map((c) => [c[0], c[2]]);
  window.location.hash = '#/?demo=voice-breeze-none';
  window.agenticComplex = createFakeBridge({ surface: 'onboarding', still: true });
  const agentd = window.agenticComplex.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (!path.startsWith('/voice/models')) return real(method as 'GET', path, body);
    calls.push([method, path, body]);
    const id = (body as { id?: string } | undefined)?.id;
    // An absent model starts no job on the first request. A second request will show progress.
    if (id === model.id && path === '/voice/models/download' && !installed && posted(path).length === 2)
      lib = { ...lib, job: { id, source: 'huggingface', fraction: 0.42, bytes: Math.round(0.42 * model.bytes), state: 'downloading', reason: null } };
    if (id === model.id && path === '/voice/models/activate' && installed)
      lib = { ...lib, current: id, models: [{ ...model, current: true }] };
    return Promise.resolve({ status: 200, body: lib });
  }) as AgenticComplexBridge['agentd']['request']);

  const router = createRouter({ routeTree: createRootRoute({ component: OnboardingPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<RouterProvider router={router} />);
  await screen.findByRole('radiogroup', { name: '角色名册' });
  return posted;
}

const modelRow = () => within(document.querySelector<HTMLElement>('[data-row="voiceModel"]')!);

async function download() {
  fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
  const key = await waitFor(() => modelRow().getByRole('button', { name: '下载' }));
  await act(async () => void fireEvent.click(key));
}

beforeEach(() => {
  pluginsOn();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('the guide\'s 声音 under Breeze', () => {
  it('puts the downloaded default model to use with one press instead of downloading it again', async () => {
    const posted = await openVoiceStep(true);
    await download();
    expect(posted('/voice/models/activate')).toEqual([['POST', { id: 'q8_0' }]]);
    expect(posted('/voice/models/download')).toEqual([]);
    expect(modelRow().queryByRole('button', { name: '下载' })).toBeNull();
  });

  it('retries an idle download only on demand and carries progress to the last step', async () => {
    const posted = await openVoiceStep(false);
    const finish = () => fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    const summary = () => document.querySelector('[data-page="onboarding"][data-step="4"]')?.textContent;
    await download();
    finish();
    await waitFor(() => expect(summary()).toContain('未下载语音模型'));
    expect(posted('/voice/models/download')).toHaveLength(1);
    await download();
    expect(posted('/voice/models/download')).toHaveLength(2);
    finish();
    await waitFor(() => expect(summary()).toContain('42%'));
  });
});
