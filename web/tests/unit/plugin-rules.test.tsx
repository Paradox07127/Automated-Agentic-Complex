// switches.ts as the one source of the plug-in rules: 对话 runs, the kernel's plug-ins, what a switch saves, and ⌘K's reads.
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { createQueryClient } from '../../src/data/queryClient';
import { mockRoutes } from '../../src/mock';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { loadPaletteIndex } from '../../src/shell/CmdPalette.data';
import { DEFAULT_PLUGINS, pluginKey, setPlugins, type PluginState } from '../../src/shell/plugins';
import { visibleRoutes } from '../../src/shell/registry';
import { chatRuns, kernelOff, pluginSaveChanges } from '../../src/shell/switches';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
});

const only = (...on: PluginId[]): PluginState => ({ ...Object.fromEntries(PLUGINS.map((p) => [p.id, false])), ...Object.fromEntries(on.map((id) => [id, true])) }) as PluginState;

describe('chatRuns', () => {
  it('is on with light_ai or harness_bridge, off without both', () => {
    expect(chatRuns(only('light_ai'))).toBe(true);
    expect(chatRuns(only('harness_bridge'))).toBe(true);
    expect(chatRuns(only('voice', 'personal_agent'))).toBe(false);
  });
});

describe('kernelOff', () => {
  const on = (...ids: PluginId[]) => (id: PluginId) => ids.includes(id);
  it('Pi needs light_ai alone', () => {
    expect(kernelOff(true, on('light_ai'))).toBeUndefined();
    expect(kernelOff(true, on('harness_bridge'))).toBe('light_ai');
  });
  it('another kernel needs harness_bridge too, light_ai named first', () => {
    expect(kernelOff(false, on('light_ai', 'harness_bridge'))).toBeUndefined();
    expect(kernelOff(false, on('light_ai'))).toBe('harness_bridge');
    expect(kernelOff(false, on())).toBe('light_ai');
  });
});

describe('pluginSaveChanges', () => {
  it('「AI 对话」 on adds harness_bridge only for another kernel than Pi', () => {
    expect(pluginSaveChanges('light_ai', true, true)).toEqual({ 'plugins.light_ai': true });
    expect(pluginSaveChanges('light_ai', true, false)).toEqual({ 'plugins.light_ai': true, 'plugins.harness_bridge': true });
  });
  it('「AI 对话」 off turns both off whatever the kernel', () => {
    for (const pi of [true, false]) expect(pluginSaveChanges('light_ai', false, pi)).toEqual({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  });
  it('编码会话 turns its reading on with it, never off', () => {
    expect(pluginSaveChanges('coding_sessions', true, true)).toEqual({ 'plugins.coding_sessions': true, agent_sessions: true });
    expect(pluginSaveChanges('coding_sessions', false, true)).toEqual({ 'plugins.coding_sessions': false });
  });
  it('any other plug-in saves its own switch alone', () => {
    expect(pluginSaveChanges('voice', true, false)).toEqual({ 'plugins.voice': true });
  });
});

describe('⌘K with the memory page’s plug-ins off', () => {
  const MEMORY: PluginId[] = ['light_ai', 'daily_brief', 'screen_awareness'];
  const serve = () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const paths: string[] = [];
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) => {
      paths.push(path.split('?')[0]!);
      return dispatch(method, path, body);
    });
    return paths;
  };

  it('sends no GET /memory and does not list it as missing', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), !MEMORY.includes(p.id)])));
    const paths = serve();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(paths).toContain('/agent/tasks'));
    expect(paths).not.toContain('/memory');
    const index = await loadPaletteIndex();
    expect(index.missing).not.toContain('/memory');
    expect(paths).not.toContain('/memory');
  });

  it('reads it while one of them is on', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id === 'daily_brief' || DEFAULT_PLUGINS[p.id]])));
    const paths = serve();
    await loadPaletteIndex();
    expect(paths).toContain('/memory');
  });
});
