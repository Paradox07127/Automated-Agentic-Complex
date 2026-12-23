// Every read and write goes to agentd on this computer, which a lost network does not stop.
import { onlineManager } from '@tanstack/react-query';
import { afterEach, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';

afterEach(() => onlineManager.setOnline(true));

it('reads and writes still run with no network', async () => {
  onlineManager.setOnline(false);
  const client = createQueryClient();
  const paused = new Promise((r) => setTimeout(() => r('paused'), 200));
  expect(await Promise.race([client.fetchQuery({ queryKey: ['x'], queryFn: async () => 'here' }), paused])).toBe('here');
  const write = client.getMutationCache().build(client, { mutationFn: async () => 'saved' }).execute(undefined);
  expect(await Promise.race([write, paused])).toBe('saved');
});
