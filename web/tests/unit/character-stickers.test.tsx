import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { StickerPane } from '../../src/pages/character/StickerPane';

const FAKE_WEBP = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSA==';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function mount() {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  let list: Array<{ name: string; means: string; source: 'package' | 'user' | 'shared'; fan: boolean }> = [
    { name: 'wave', means: 'hello', source: 'package', fan: false },
    { name: 'shy', means: 'blushing', source: 'package', fan: true },
    { name: 'tea', means: 'shared tea break', source: 'shared', fan: false },
  ];
  const posted: unknown[] = [];
  const patched: unknown[] = [];
  const deleted: string[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    if (method === 'GET' && path === '/characters/si/stickers') return { status: 200, body: { stickers: list } };
    if (method === 'POST' && path === '/characters/si/stickers') {
      posted.push(body);
      const row = { name: 'u_01020304', means: (body as { means: string }).means, source: 'user' as const, fan: false };
      list = [...list, row];
      return { status: 201, body: { sticker: row } };
    }
    if (method === 'PATCH' && path === '/characters/si/stickers/u_01020304') {
      patched.push(body);
      list = list.map((s) => (s.name === 'u_01020304' ? { ...s, means: (body as { means: string }).means } : s));
      return { status: 200, body: { sticker: list.find((s) => s.name === 'u_01020304') } };
    }
    if (method === 'DELETE' && path === '/characters/si/stickers/u_01020304') {
      deleted.push(path);
      list = list.filter((s) => s.name !== 'u_01020304');
      return { status: 200, body: { deleted: true } };
    }
    return { status: 200, body: {} };
  });
  window.agenticComplex = bridge;
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 320, height: 160, close: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    imageSmoothingQuality: 'low',
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(FAKE_WEBP);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toast = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <StickerPane
        character="si"
        name="祀"
        stickers={{
          wave: { src: '/si/wave.webp', fan: false },
          shy: { src: '/si/shy.webp', fan: true },
          tea: { src: '/si/tea.webp', fan: false },
          u_01020304: { src: '/si/u_01020304.webp', fan: false },
        }}
        toast={toast}
      />
    </QueryClientProvider>,
  );
  return { posted, patched, deleted, toast };
}

it('lists built-in and shared stickers, then uploads, renames, and deletes a custom sticker', async () => {
  const { posted, patched, deleted, toast } = mount();
  await screen.findByText('自带表情包');
  screen.getByText('通用表情包');
  expect(screen.getByAltText('hello').getAttribute('src')).toBe('/si/wave.webp');
  expect(screen.getByAltText('shared tea break').getAttribute('src')).toBe('/si/tea.webp');
  screen.getByText('同人');

  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [new File(['x'], 'happy.png', { type: 'image/png' })] } });
  const meansBox = await screen.findByLabelText('名称或含义');
  fireEvent.change(meansBox, { target: { value: '开心比耶' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));

  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0]).toMatchObject({ means: '开心比耶' });
  await screen.findByText('开心比耶');
  expect(toast).toHaveBeenCalledWith('已添加表情包');

  const row = () => document.querySelector<HTMLElement>('[data-sticker-row="u_01020304"]')!;
  fireEvent.click(within(row()).getByRole('button', { name: '编辑含义' }));
  fireEvent.change(within(row()).getByLabelText('名称或含义'), { target: { value: '超级开心' } });
  fireEvent.click(within(row()).getByRole('button', { name: '保存' }));

  await waitFor(() => expect(patched).toEqual([{ means: '超级开心' }]));
  await screen.findByText('超级开心');

  fireEvent.click(within(row()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(deleted).toEqual(['/characters/si/stickers/u_01020304']));
  await waitFor(() => expect(screen.queryByText('超级开心')).toBeNull());
});
