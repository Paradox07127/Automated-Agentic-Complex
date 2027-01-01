// The collaboration bar: the shell holds all of its state, and its page draws that and names what the user did.

/** What she does for the request that runs, and what the last one ended for want of. */
export interface BarDoing {
  /** `since`: Unix ms. `op` and `name`: the kind of her step and what it is on. */
  step: { stage: 'think' | 'act' | 'view' | 'look' | 'search' | 'user' | 'count' | 'reconnect'; since: number; op?: string; name?: string } | null;
  need: 'accessibility' | 'input_monitoring' | 'computer_use' | 'busy' | 'picture' | null;
}

export interface BarView extends BarDoing {
  /** The field's words; a new `rev` replaces what the page shows. */
  text: string;
  rev: number;
  status: string;
  tone: '' | 'progress' | 'reply';
  /** The scope, or how the session rests. */
  dot: string;
  /** Her pictures of the screen are coming. */
  receiving: boolean;
  sending: boolean;
  /** What the user says now; `since` is null while the microphone opens. */
  take: { since: number | null; levels: number[] } | null;
  /** `press`: a button to speak; the others while she keeps listening: open, closed until she has spoken, or off by the user. */
  mic: 'none' | 'press' | 'open' | 'waits' | 'muted';
  /** The words came from the microphone and can be taken back. */
  heard: boolean;
  /** She works on something 停止 can stop, and pressing Esc twice in any app does it too. */
  stops: boolean;
  escapes: boolean;
  card: { token: string; text: string } | null;
  /** The session ended by itself; the bar stays to start another. */
  ended: null | 'offer' | 'starting';
  /** A new number asks for the keyboard. */
  focus: number;
}

/** What the user did in the bar, with its own fields. `touch`: a key or a click in the field; `enter` and
 *  `leave`: the cursor came into it or left it. `size`: how high the page is and which of its rects take the pointer. `hold`: a
 *  button went down in the page, or came up again. `settings`: the place where the user allows what `need` names. */
export type BarAct = 'edit' | 'send' | 'touch' | 'enter' | 'leave' | 'mic' | 'undo' | 'stop' | 'confirm' | 'decline' | 'escape'
  | 'restart' | 'end' | 'size' | 'hold' | 'settings';

/** What goes with an act. Rects are in the page's CSS px. */
export interface BarFields {
  text?: string;
  press?: 'down' | 'up' | 'end';
  height?: number;
  solid?: { x: number; y: number; width: number; height: number }[];
  on?: boolean;
  /** `confirm` and `decline`: the card that was on screen. */
  token?: string;
}

/** `window.collaboration`, all that the bar's page can reach of the shell. */
export interface BarBridge {
  onView(show: (view: BarView) => void): () => void;
  act(act: BarAct, fields?: BarFields): void;
}
