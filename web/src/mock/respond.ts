import type { MockResponse, MockRoute } from './types';

export const ok = (body: unknown, status = 200): MockResponse => ({ status, body });
export const bad = (error: string, status = 400, extra: object = {}): MockResponse => ({ status, body: { error, ...extra } });
/** A read that never answers, for `state=loading`. */
export const never = () => new Promise<never>(() => {});
/** A request body as a record; anything else reads as empty. */
export const obj = (body: unknown): Record<string, unknown> => (body != null && typeof body === 'object' ? (body as Record<string, unknown>) : {});

/** Reads and writes of a settings row whose `token` is write-only: a read says `token_set`. */
export function tokenSettings<T extends object>(path: string, settings: T) {
  let token = '';
  const read = () => ({ ...settings, token_set: token !== '', token_elsewhere: false });
  const routes: MockRoute[] = [
    { method: 'GET', path, handler: () => ok(read()) },
    {
      method: 'PUT',
      path,
      handler: ({ body }) => {
        const { token: typed = token, ...sent } = body as Partial<T> & { token?: string };
        token = typed;
        Object.assign(settings, sent);
        return ok(read());
      },
    },
  ];
  return { read, routes };
}
