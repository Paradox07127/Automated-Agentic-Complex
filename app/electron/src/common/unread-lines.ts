// 未读: her lines and thoughts the bubble put away on their timer before the user looked, newest first, for the status
// chip to open again. They live only here and are gone after a restart.
import { BridgeFailure } from './bridge.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

const UNREAD_LIMIT = 5;

/** protocol.ts `UnreadItem`. */
export interface UnreadItem { kind: 'line' | 'thought'; id: string; text: string }

/** `desktop.unread`'s argument. */
export function parseUnread(arg: unknown): UnreadItem {
  const o = asObject(arg);
  if (!o || (o.kind !== 'line' && o.kind !== 'thought') || typeof o.id !== 'string' || o.id === '' || typeof o.text !== 'string' || o.text === '') {
    throw new BridgeFailure('invalid_args', 'an UnreadItem');
  }
  return { kind: o.kind, id: o.id, text: o.text };
}

export class UnreadLines {
  private items: UnreadItem[] = [];

  add(item: UnreadItem): void {
    this.items = [item, ...this.items.filter((x) => x.id !== item.id)].slice(0, UNREAD_LIMIT);
  }

  /** Takes the newest out to show again; null with none. */
  open(): UnreadItem | null {
    return this.items.shift() ?? null;
  }

  /** The user answered `id`; false when it was not unread. */
  drop(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    return this.items.length !== before;
  }

  /** `desktop.onState`'s `unread`: how many, and the newest one's text; null with none. */
  view(): { count: number; text: string } | null {
    const newest = this.items[0];
    return newest ? { count: this.items.length, text: newest.text } : null;
  }
}
