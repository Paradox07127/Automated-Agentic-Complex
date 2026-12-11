import { Btn } from './Btn';
import type { RegionProps } from './Region';

const AT = new Date(2026, 9, 29, 14, 31).getTime();
const rows = ['新对话 │ 14:02', '整理周报 │ 13:40', '修复登录 │ 11:15'];
const list = (d: string[]) => (
  <ul style={{ margin: 0, padding: 0, listStyle: 'none', font: 'var(--ef-t-row)' }}>
    {d.map((r) => (
      <li key={r}>{r}</li>
    ))}
  </ul>
);
const base = { what: '会话', reserve: { rows: 3 }, children: list } as const;

export const RegionDemos: Array<{ name: string; props: RegionProps<string[]> }> = [
  { name: 'ok', props: { ...base, q: { status: 'success', data: rows, dataUpdatedAt: AT } } },
  { name: 'loading', props: { ...base, q: { status: 'pending', data: undefined, isFetching: true } } },
  { name: 'slow', props: { ...base, q: { status: 'pending', data: undefined, isFetching: true, startedAt: Date.now() - 12_000, refetch: () => undefined } } },
  { name: 'refreshing', props: { ...base, q: { status: 'success', data: rows, isFetching: true, dataUpdatedAt: AT } } },
  { name: 'empty', props: { ...base, q: { status: 'success', data: [], dataUpdatedAt: AT }, empty: { text: '今天还没有会话', action: <Btn size="sm" variant="secondary">新对话</Btn> } } },
  { name: 'stale', props: { ...base, q: { status: 'error', data: rows, error: new Error('后台没有响应'), dataUpdatedAt: AT, refetch: () => undefined } } },
  { name: 'failed', props: { ...base, q: { status: 'error', data: undefined, error: new Error('后台没有响应'), refetch: () => undefined } } },
];
