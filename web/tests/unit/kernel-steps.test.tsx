import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

it('stops Pi at ② while its provider has no key, and leads to the key row', async () => {
  const saved = (await window.agenticComplex!.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
  const models = { ...saved, provider: 'anthropic' as const, backends: { ...saved.backends, anthropic: { ...saved.backends.anthropic, has_key: false } } };
  const runtime = runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: '', auth_source: 'api_key', ready: true, error: null } as WireRuntimePublic);
  const goRow = vi.fn();
  render(
    <SettingsHost native={await demoNative(null)} runtime={runtime} models={models} goRow={goRow}>
      <KernelGroup />
    </SettingsHost>,
  );
  const cells = within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getAllByRole('listitem');
  expect(cells.slice(0, 3).map((c) => within(c).getByText(/^(已完成|待完成|等待前置步骤)$/).textContent)).toEqual(['已完成', '待完成', '等待前置步骤']);
  await act(async () => void fireEvent.click(within(cells[1]!).getByRole('button', { name: '前往填写' })));
  expect(goRow).toHaveBeenCalledWith('apikey');
  expect(document.querySelector('[data-row="apikey"]')).not.toBeNull();
});
