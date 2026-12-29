// One `workspace.watch` on the helper and its `workspace.changed` events for every shell subscriber.
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';

type WorkspaceListener = (data: Record<string, unknown>) => void;

const asked = new WeakMap<HelperPort, Promise<HelperAnswer<'workspace.watch'>>>();

export function trackWorkspace(helper: HelperPort, pending: Promise<HelperAnswer<'workspace.watch'>>) {
  asked.set(helper, pending);
  void pending.then((r) => { if (!r.ok) asked.delete(helper); });
  return pending;
}

export class WorkspaceWatch {
  private readonly helper: HelperPort;
  private readonly listeners = new Set<WorkspaceListener>();

  constructor(helper: HelperPort) {
    this.helper = helper;
  }

  ensure(): Promise<HelperAnswer<'workspace.watch'>> {
    return asked.get(this.helper) ?? trackWorkspace(this.helper, this.helper.request('workspace.watch', { enabled: true }));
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
