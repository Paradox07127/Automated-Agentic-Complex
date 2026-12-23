import type { WireInteraction } from '../../src/domain/wire';
import { atS } from '../../src/mock/fixtures';
import { CHARACTER, T3 } from '../../src/mock/fixtures/ids';

/** A character exact-call approval (`kind: approval`) with its preview, as `GET /agent/interactions` lists it. */
export const WIRE_INTERACTION_APPROVAL: WireInteraction = {
  request_id: 'b2d3e4f5a60718293a4b5c6d7e8f9012',
  run_id: 'run-9c1e',
  kind: 'approval',
  state: 'pending',
  revision: 1,
  answer: null,
  conversation_id: null,
  generation: 0,
  created_at: atS(14, 31),
  expires_at: atS(14, 34),
  data: {
    questions: [{ id: 'decision', question: '允许写入 ~/Documents/开销/10 月.xlsx？', options: [{ label: '允许' }, { label: '拒绝' }] }],
    preview: { path: '~/Documents/开销/10 月.xlsx' },
    preview_text: '{\n  "path": "~/Documents/开销/10 月.xlsx"\n}',
    character_id: CHARACTER,
    scope_id: null,
    user_text: '',
    job_id: T3.slice('job:'.length),
  },
};
