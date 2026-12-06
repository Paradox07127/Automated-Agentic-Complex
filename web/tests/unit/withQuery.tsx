import { QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { createQueryClient } from '../../src/data/queryClient';

/** Testing Library's `wrapper` for a part that reads through react-query: one client for the life of the render. */
export function WithQuery({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
