// `avatar.motionChain.*` types: edits of her motion chains, which agentd keeps over the character pack; re-exported by protocol.ts.

/** By clip, what the user changed over the pack: the clips it leads on to and its hold in seconds, null for none. */
export type ChainLinks = Record<string, { next?: string | null; exit?: string | null; hold_seconds?: number | null }>;

/** `index` counts segments from 0 and is ≥ 1. */
export interface ChainPlacement {
  op: 'replace' | 'insert';
  chain: string;
  index: number;
  clip: string;
}

/** `hold` in seconds, only on a loop, null for the loop's own. */
export type ChainEdit = { op: 'set'; clip: string; hold: number | null } | ChainPlacement;

interface ChainProposal {
  character: string;
  /** Agentd's `<id>@<version>#<overlay revision>` of the installed pack the edits were made against. */
  package_key: string;
  /** The links the edits start from, the ones kept now when absent; `{}` with no edits puts every chain back as the pack ships it. */
  links?: ChainLinks;
  /** Applied in order. */
  edits: ChainEdit[];
}

export interface MotionChainOps {
  /**
   * Keeps the links the edits make, plays by them at once and answers with them. Rejects, changing nothing, with `stale`,
   * `chain_refused` (detail: a JSON list of problems, each `reason` maybe with `:<clip>` or `:<a>><b>`), `failed`,
   * `character_changed` or `offline`.
   */
  apply(p: ChainProposal): Promise<ChainLinks>;
}
