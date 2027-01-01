import { clickRoute, type NoteContent, noteContent, type SystemNote } from '../../common/notify.ts';
import { openAnnouncement } from '../menus/shell.ts';

interface ShownNote {
  on(event: 'show' | 'click' | 'close', listener: () => void): unknown;
  on(event: 'failed', listener: (event: unknown, error: string) => void): unknown;
  show(): void;
  close(): void;
}

interface NotifierPorts {
  supported(): boolean;
  create(content: NoteContent): ShownNote;
  notificationPath(id: string): string | null;
  openMain(route: string): void;
  recent: { open(id: string): string | null };
  /** Read before each post: the system fires `show` for one it then does not present. */
  granted(): Promise<boolean>;
}

export class SystemNotifier {
  private readonly ports: NotifierPorts;
  /** Electron takes a notification away once its object is collected. `settle`: whether it showed, for the post that waits. */
  private readonly held = new Map<string, { shown: ShownNote; settle: (showed: boolean) => void }>();

  constructor(ports: NotifierPorts) {
    this.ports = ports;
  }

  async post(note: SystemNote): Promise<boolean> {
    if (!this.ports.supported()) return false;
    const granted = this.ports.granted().catch(() => false);
    const shown = this.ports.create(noteContent(note));
    this.withdraw([note.id]);
    const { promise: showed, resolve: settle } = Promise.withResolvers<boolean>(), entry = { shown, settle };
    this.held.set(note.id, entry);
    const end = (taken: boolean) => {
      // A later one may have its id.
      if (this.held.get(note.id) === entry) this.held.delete(note.id);
      settle(taken);
    };
    shown.on('click', () => {
      end(true);
      if (!openAnnouncement(this.ports.recent, this.ports.openMain, note.id)) this.ports.openMain(clickRoute(note, this.ports.notificationPath(note.id)));
    });
    shown.on('show', () => settle(true));
    shown.on('close', () => end(true));
    shown.on('failed', () => end(false));
    shown.show();
    return await showed && await granted;
  }

  /** Takes them away; a post still waiting counts as taken, since nobody wants it any more. */
  withdraw(ids: string[]): void {
    for (const id of ids) {
      const entry = this.held.get(id);
      this.held.delete(id);
      entry?.shown.close();
      entry?.settle(true);
    }
  }
}
