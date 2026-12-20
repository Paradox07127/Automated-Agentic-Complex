import type { MockResponse } from './types';

export const ok = (body: unknown, status = 200): MockResponse => ({ status, body });
export const bad = (error: string, status = 400, extra: object = {}): MockResponse => ({ status, body: { error, ...extra } });
/** A request body as a record; anything else reads as empty. */
export const obj = (body: unknown): Record<string, unknown> => (body != null && typeof body === 'object' ? (body as Record<string, unknown>) : {});
