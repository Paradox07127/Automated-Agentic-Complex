// `avatar.motionChain.*` types: a structure proposal for agentd's `motion_tool.py chain` command, re-exported by protocol.ts.

/** One edit, applied in order. `index` counts segments from 0 and is ≥ 1; `hold` only on a loop. */
export type ChainEdit =
  | { op: 'set'; clip: string; hold: number }
  | { op: 'replace'; chain: string; index: number; clip: string }
  | { op: 'insert'; chain: string; index: number; clip: string };

/** Puts every chain back as the pack ships it, keeping the imports; the only edit of its proposal. */
interface ChainRestore {
  op: 'restore';
}

/** `package_key` is agentd's `<id>@<version>#<overlay revision>` of the installed pack the edits were made against. */
export interface ChainProposal {
  schema: 'endfield-motion-chain-proposal/v1';
  character: string;
  package_key: string;
  edits: ChainEdit[] | [ChainRestore];
}

/** `avatar.motionChain.apply`: the pack's new version. */
interface ChainApplied {
  ok: true;
  character: string;
  version: string;
}

export interface MotionChainOps {
  /**
   * Writes the proposal into her pack; agentd takes it up while she stays on the desktop. Rejects with `stale`, `bad_proposal` or
   * `chain_refused` (detail: a JSON list of problems, each `reason` maybe with `:<clip>` or `:<a>><b>`), `busy`, `validate_failed`, `internal`, `invalid_args` or `not_implemented`.
   */
  apply(p: ChainProposal): Promise<ChainApplied>;
}
