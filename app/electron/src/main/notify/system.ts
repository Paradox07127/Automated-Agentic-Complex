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
  /** Electron takes a notification away once its object is collected. */
  private readonly held = new Map<string, ShownNote>();

  constructor(ports: NotifierPorts) {
    this.ports = ports;
  }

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

  withdraw(ids: string[]): void {
    for (const id of ids) {
      this.held.get(id)?.close();
      this.held.delete(id);
    }
  }
}
