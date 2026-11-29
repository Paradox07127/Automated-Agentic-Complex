// Shared `workspace.watch` registration and `workspace.changed` fan-out across shell subscribers.
import type { HelperAnswer } from '../../common/push-to-talk.ts';

export interface WorkspaceHelper {
  request(op: string, params?: Record<string, unknown>): Promise<HelperAnswer>;
}

export type WorkspaceListener = (data: Record<string, unknown>) => void;

export class WorkspaceWatch {
  private readonly helperRef: WorkspaceHelper;
  private readonly listeners = new Set<WorkspaceListener>();
  private watched = false;
  private lastOk: HelperAnswer | null = null;
  private pending: Promise<HelperAnswer> | null = null;

  constructor(helper: WorkspaceHelper) {
    this.helperRef = helper;
  }

  /** Ensures `workspace.watch` is registered once on the helper; retries on subsequent calls if a prior attempt failed. */
  ensure(): Promise<HelperAnswer> {
    if (this.watched && this.lastOk !== null) return Promise.resolve(this.lastOk);
    if (this.pending !== null) return this.pending;
    const req = this.helperRef.request('workspace.watch', { enabled: true }).then((r) => {
      if (r.ok) {
        this.watched = true;
        this.lastOk = r;
      }
      return r;
    }).finally(() => {
      if (this.pending === req) this.pending = null;
    });
    this.pending = req;
    return req;
  }

  /** Subscribes to `workspace.changed` event payloads; returns an unsubscribe callback. */
  subscribe(listener: WorkspaceListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Fans out a helper `workspace.changed` event to all active subscribers. */
  event(name: string, data: Record<string, unknown>): void {
    if (name !== 'workspace.changed') return;
    for (const listener of [...this.listeners]) listener(data);
  }
}
