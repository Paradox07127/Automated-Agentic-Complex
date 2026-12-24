import type { WireApproval } from '../../src/domain/wire';
import { atS } from '../../src/mock/fixtures';
import { CHARACTER, T3 } from '../../src/mock/fixtures/ids';

/** An approval of her own work, as `GET /approvals` lists it: one of her jobs asks, and nothing limits how long it waits. */
export const WIRE_WORK_APPROVAL: WireApproval = {
  request_id: 'b2d3e4f5a60718293a4b5c6d7e8f9012', generation: 3, display_session: null, source: 'agentd', session_id: 'run-9c1e', agent_id: null,
  work: { run_id: 'run-9c1e', conversation_id: null, character_id: CHARACTER, job_id: T3.slice('job:'.length), agent: null },
  kind: 'tool', dispatch: null, tool_name: 'write_file', title: '允许写入 ~/Documents/开销/10 月.xlsx？', tool_summary: 'path：~/Documents/开销/10 月.xlsx',
  summary_truncated: false, summary_length: null, content_preview: null, content_preview_truncated: false, content_preview_length: 0,
  cwd: null, dangerous: false, danger_rule: null, trace_id: null, options: ['allow', 'deny'], session_scope: null, status: 'pending',
  created_at: atS(14, 31), seconds_left: null,
};
