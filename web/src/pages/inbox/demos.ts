import type { Demo } from '../../shell/types';

export const demos: Demo[] = [
  { name: 'default', params: {} },
  { name: 'loading', params: { state: 'loading' } },
  { name: 'offline', params: { state: 'error' } }, // 从没取到过，又连不上 GitHub
  { name: 'empty', params: { state: 'empty' } },
];
