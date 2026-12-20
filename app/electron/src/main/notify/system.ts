// StackSource's `notifier` over Electron's `Notification`, and what a click on one opens.
import { clickRoute, type NoteContent, noteContent } from '../../common/notify.ts';
import type { SystemNote } from '../../common/stack-source.ts';
import { openAnnouncement } from '../menus/shell.ts';

/** The part of an Electron `Notification` this uses. */
export interface ShownNote {
  on(event: 'show' | 'click' | 'close', listener: () => void): unknown;
  on(event: 'failed', listener: (event: unknown, error: string) => void): unknown;
  show(): void;
  close(): void;
}

export interface NotifierPorts {
  /** `Notification.isSupported()`. */
  supported(): boolean;
  /** `new Notification(content)`. */
  create(content: NoteContent): ShownNote;
  /** StackSource.notificationPath, read at the click. */
  notificationPath(id: string): string | null;
  /** Opens the main window at a hash route and brings it to the front. */
  openMain(route: string): void;
  /** 最近消息, read first at the click. */
  recent: { open(id: string): string | null };
  /** True only when the helper's `permissions.status` notifications state reads `granted` (macOS's grant of the app, Windows'
   *  toast setting of its AppUserModelID; Electron reports a toast shown even when the system drops it), read before each post. */
  granted(): Promise<boolean>;
}

export class SystemNotifier {
  private readonly ports: NotifierPorts;
  /** Posted and not withdrawn, clicked, closed or refused; Electron takes a notification away once its object is collected. */
  private readonly held = new Map<string, ShownNote>();

  constructor(ports: NotifierPorts) {
    this.ports = ports;
  }

  /** True once the system showed it and its notifications read as allowed; false when it has none, refused this one, or
   *  they are not known to be allowed: the system fires `show` for one it then does not present, so such a note is still
   *  posted but a reminder stays due for its card. */
  async post(note: SystemNote): Promise<boolean> {
    if (!this.ports.supported()) return false;
    const granted = this.ports.granted();
    const shown = this.ports.create(noteContent(note));
    this.held.set(note.id, shown);
    shown.on('click', () => {
      this.held.delete(note.id);
      if (!openAnnouncement(this.ports.recent, this.ports.openMain, note.id)) this.ports.openMain(clickRoute(note, this.ports.notificationPath(note.id)));
    });
    shown.on('close', () => { this.held.delete(note.id); });
    const showed = await new Promise<boolean>((resolve) => {
      shown.on('show', () => resolve(true));
      shown.on('failed', () => {
        this.held.delete(note.id);
        resolve(false);
      });
      shown.show();
    });
    return showed && await granted;
  }

  /** Takes back the notifications of settled announcements. */
  withdraw(ids: string[]): void {
    for (const id of ids) {
      this.held.get(id)?.close();
      this.held.delete(id);
    }
  }
}
