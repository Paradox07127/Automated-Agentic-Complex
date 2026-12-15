import type { Demo } from '../../shell/types';

// src/mock/play.ts answers each `demo` with its snapshot; without one the mock table plays a real game.
export const demos: Demo[] = [
  { name: 'default', params: { plugins: 'card_game' } },
  { name: 'none', params: { plugins: 'card_game', demo: 'none' } },
  { name: 'turn', params: { plugins: 'card_game', demo: 'turn' } },
  { name: 'wait', params: { plugins: 'card_game', demo: 'wait' } },
  { name: 'round', params: { plugins: 'card_game', demo: 'round' } },
  { name: 'over', params: { plugins: 'card_game', demo: 'over' } },
  { name: 'light', params: { plugins: 'card_game', demo: 'turn', theme: 'light' } },
  { name: 'scene', params: { plugins: 'card_game', demo: 'turn', scene: 'inn' } }, // 客栈场景做底：她坐在左边牌桌前，牌桌面板在右
  { name: 'off', params: {} },
];
