// One `workspace.watch` on the helper and its `workspace.changed` events for every shell subscriber.
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';

type WorkspaceListener = (data: Record<string, unknown>) => void;

export class WorkspaceWatch {
  private readonly helper: HelperPort;
  private readonly listeners = new Set<WorkspaceListener>();
  /** The watch asked for; null before the first ask and after a refused one, which the next `ensure` repeats. */
  private asked: Promise<HelperAnswer<'workspace.watch'>> | null = null;

  constructor(helper: HelperPort) {
    this.helper = helper;
  }

  ensure(): Promise<HelperAnswer<'workspace.watch'>> {
    return this.asked ??= this.helper.request('workspace.watch', { enabled: true }).then((r) => {
      if (!r.ok) this.asked = null;
      return r;
    });
  }

  /** Subscribes to `workspace.changed` payloads; returns the unsubscribe. */
  subscribe(listener: WorkspaceListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A helper event. */
  event(name: string, data: Record<string, unknown>): void {
    if (name === 'workspace.changed') for (const listener of [...this.listeners]) listener(data);
  }
}
