// Screenshot-able desktop panel states: open `stack.html#<path>?<params>` (plus `still=1`, `theme=light|dark`).
// The fake bridge reads `demo=` for the anchor, desktop state and presence, `mode=` for the layer the cmd page opens
// (`mode=input`: 快速输入 in the bubble) and `dock=` for her hover buttons. `demo=chip-offline` takes agentd away on any
// panel, `plugins=light_ai` leaves 屏幕识读 off, `demo=logged-out` leaves no model, `gpu=background|settings` sends high GPU load in the stats, and `mute=1` mutes her voice.
// Pure data so an e2e spec can import the list.

export type DesktopPath = '/cmd' | '/console' | '/bubble' | '/chip' | '/dock' | '/cards';

export interface DesktopDemo {
  name: string;
  path: DesktopPath;
  params: Record<string, string>;
}

export const DESKTOP_DEMOS: DesktopDemo[] = [
  { name: 'cmd-ring', path: '/cmd', params: { mode: 'ring' } },
  { name: 'cmd-ring-quiet-on', path: '/cmd', params: { mode: 'ring', demo: 'quiet' } },
  { name: 'cmd-ring-play', path: '/cmd', params: { mode: 'ring', level: 'play' } },
  { name: 'console-panel', path: '/console', params: {} },
  { name: 'console-panel-offline', path: '/console', params: { demo: 'console-offline' } },
  { name: 'bubble-thought', path: '/bubble', params: { demo: 'thought' } },
  { name: 'bubble-speech', path: '/bubble', params: { demo: 'speech' } },
  { name: 'bubble-talk', path: '/bubble', params: { demo: 'talk' } },
  { name: 'bubble-long', path: '/bubble', params: { demo: 'long' } },
  { name: 'bubble-reminder', path: '/bubble', params: { demo: 'reminder' } },
  { name: 'bubble-done', path: '/bubble', params: { demo: 'done' } },
  { name: 'bubble-error', path: '/bubble', params: { demo: 'error' } },
  { name: 'bubble-confirm', path: '/bubble', params: { demo: 'confirm' } },
  { name: 'bubble-input', path: '/bubble', params: { mode: 'input' } },
  { name: 'bubble-input-offline', path: '/bubble', params: { mode: 'input', demo: 'chip-offline' } },
  { name: 'bubble-input-nomodel', path: '/bubble', params: { mode: 'input', demo: 'logged-out' } },
  { name: 'bubble-hidden', path: '/bubble', params: { demo: 'hidden' } },
  { name: 'chip-waiting', path: '/chip', params: { dock: 'closed' } },
  { name: 'chip-running', path: '/chip', params: { demo: 'chip-run', dock: 'closed' } },
  { name: 'chip-error', path: '/chip', params: { demo: 'chip-failed', dock: 'closed' } },
  { name: 'chip-offline', path: '/chip', params: { demo: 'chip-offline', dock: 'closed' } },
  { name: 'chip-gpu-load', path: '/chip', params: { demo: 'busy', gpu: 'settings', dock: 'closed' } },
  { name: 'chip-muted', path: '/chip', params: { demo: 'quiet', mute: '1', dock: 'closed' } },
  { name: 'dock-right', path: '/dock', params: { dock: 'right' } },
  { name: 'dock-left', path: '/dock', params: { dock: 'left' } },
  { name: 'dock-split', path: '/dock', params: { dock: 'split', demo: 'quiet' } },
  { name: 'dock-compact', path: '/dock', params: { dock: 'compact' } },
  { name: 'dock-split-compact', path: '/dock', params: { dock: 'split-compact' } },
  { name: 'dock-offline', path: '/dock', params: { dock: 'right', demo: 'chip-offline' } },
  { name: 'dock-look-off', path: '/dock', params: { dock: 'right', plugins: 'light_ai' } },
  // 桌面打牌 over src/mock/play.ts's tables: the page plays on from each. Her seat is the desktop mock's (bridge/fake/overlays.ts
  // fakeCards); `seat=none` leaves her unplaced, her HP and points in the plate by the keys.
  { name: 'cards-none', path: '/cards', params: { demo: 'none' } },
  { name: 'cards-turn', path: '/cards', params: { demo: 'turn' } },
  { name: 'cards-fan', path: '/cards', params: { demo: 'fan' } },
  { name: 'cards-wait', path: '/cards', params: { demo: 'wait' } },
  { name: 'cards-round', path: '/cards', params: { demo: 'round' } },
  { name: 'cards-over', path: '/cards', params: { demo: 'over' } },
  { name: 'cards-unseated', path: '/cards', params: { demo: 'turn', seat: 'none' } },
  // The shop layer (src/mock/play.ts): the round summary, the shop, a shelf with no relic slot left, waiting for her, each
  // pending choice and a relic report. Without the game UI art the goods show their kind.
  { name: 'cards-settle', path: '/cards', params: { demo: 'settle' } },
  { name: 'cards-shop', path: '/cards', params: { demo: 'shop' } },
  { name: 'cards-shop-full', path: '/cards', params: { demo: 'shopfull' } },
  { name: 'cards-shop-wait', path: '/cards', params: { demo: 'shopwait' } },
  { name: 'cards-pack', path: '/cards', params: { demo: 'pack' } },
  { name: 'cards-change', path: '/cards', params: { demo: 'change' } },
  { name: 'cards-suit', path: '/cards', params: { demo: 'suit' } },
  { name: 'cards-peek', path: '/cards', params: { demo: 'peek' } },
  { name: 'cards-rewind', path: '/cards', params: { demo: 'rewind' } },
  { name: 'cards-relic', path: '/cards', params: { demo: 'relic' } },
];
