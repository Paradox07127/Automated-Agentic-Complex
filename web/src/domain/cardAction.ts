import type { NavTarget } from '../shell/nav';

/** What a card can ask the desktop panels to do; useStackActions carries each one out through the bridge. */
export type CardAction =
  | { type: 'decide'; id: string; decision: 'allow' | 'deny' | 'allow_session'; generation: number }
  | { type: 'answer'; id: string; expected_version: number; answers: Record<string, string[]> }
  | { type: 'collapse'; id: string }
  | { type: 'archive'; id: string }
  /** 下载 or 重试 on the voice hint's recognition model card. */
  | { type: 'download'; id: string }
  | { type: 'snooze'; id: string; commitments: string[]; minutes: 15 }
  /** Opens the main window at a target (shell/nav.ts). */
  | { type: 'open'; to: NavTarget; message: string };

export type Act = (a: CardAction) => void;
