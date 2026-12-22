import { onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';

afterEach(() => onlineManager.setOnline(true));

describe('the app’s QueryClient with no network', () => {
  // Every read and write goes to agentd on this computer, which a lost network does not stop.
  it('still runs a read', async () => {
    onlineManager.setOnline(false);
    const read = vi.fn(async () => 'here');
    expect(await createQueryClient().fetchQuery({ queryKey: ['x'], queryFn: read })).toBe('here');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('still runs a write', async () => {
    onlineManager.setOnline(false);
    const write = vi.fn(async () => 'saved');
    const client = createQueryClient();
    const done = client.getMutationCache().build(client, { mutationFn: write }).execute(undefined);
    expect(await Promise.race([done, new Promise((r) => setTimeout(() => r('paused'), 200))])).toBe('saved');
  });
});
