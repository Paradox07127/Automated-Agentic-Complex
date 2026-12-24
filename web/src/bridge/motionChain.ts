// `avatar.motionChain.*` types: a structure proposal for agentd's `motion_tool.py chain` command, re-exported by protocol.ts.

/** A clip's own links and hold; `hold` in seconds, only on a loop, null for none. */
export interface ChainSet {
  op: 'set';
  clip: string;
  next?: string | null;
  exit?: string | null;
  hold?: number | null;
}

/** `index` counts segments from 0 and is ≥ 1. */
export interface ChainPlacement {
  op: 'replace' | 'insert';
  chain: string;
  index: number;
  clip: string;
}

/** One edit, applied in order. */
export type ChainEdit = ChainSet | ChainPlacement;

/** Puts every chain back as the pack ships it, keeping the imports; only the first edit of its proposal. The sets right after it
 *  are a state the pack was in. */
interface ChainRestore {
  op: 'restore';
}

/** `package_key` is agentd's `<id>@<version>#<overlay revision>` of the installed pack the edits were made against. */
export interface ChainProposal {
  schema: 'endfield-motion-chain-proposal/v1';
  character: string;
  package_key: string;
  edits: ChainEdit[] | [ChainRestore, ...ChainEdit[]];
  /** A step back or forward: back to no edits, it keeps the edits that wait for a motion the pack lacks, which a restore drops. */
  step?: true;
}

/** `avatar.motionChain.apply`: the user's edits of the chains against what the pack ships, before and after. */
interface ChainApplied {
  before: ChainSet[];
  after: ChainSet[];
}

export interface MotionChainOps {
  /**
   * Writes the proposal into her pack; agentd takes it up while she stays on the desktop. Rejects with `stale`, `bad_proposal` or
   * `chain_refused` (detail: a JSON list of problems, each `reason` maybe with `:<clip>` or `:<a>><b>`), `busy`, `validate_failed`, `internal`, `invalid_args` or `not_implemented`.
   */
  apply(p: ChainProposal): Promise<ChainApplied>;
  /** The edits her desktop renderer read as it loaded her; null while none was made since. */
  atStart(): Promise<ChainSet[] | null>;
}
