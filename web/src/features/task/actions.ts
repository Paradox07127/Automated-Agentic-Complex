/** Everything a task view can ask the page to do. Stop always goes through the shared confirm. */
export type TaskAction =
  | { kind: 'accept'; deliveryId: string }
  | { kind: 'reject'; deliveryId: string; note: string; useCurrentKernel: boolean }
  | { kind: 'continue'; note: string; useCurrentKernel: boolean }
  | { kind: 'stop' }
  | { kind: 'open_pending'; pendingId: string }
  /** The task's turn on 诊断 › 对话轮次; the turn list when the task has no run. */
  | { kind: 'open_timeline' }
  | { kind: 'jump_terminal'; sessionId: string }
  | { kind: 'open_artifact'; path: string }
  | { kind: 'reveal_artifact'; path: string }
  | { kind: 'copy_path'; path: string }
  | { kind: 'open_settings'; group: string; item?: string }
  | { kind: 'open_latest' }
  | { kind: 'send_session'; text: string }
  | { kind: 'retry_steps' };
