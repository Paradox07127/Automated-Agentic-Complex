// `guide` ops of the bridge, re-exported by protocol.ts.

/** The page tours the user finished or skipped, by tour id; config.json's `guide_seen`. */
export interface GuideState {
  seen: string[];
}

export interface GuideOps {
  state(): Promise<GuideState>;
  /** Adds the tour to `seen`. */
  mark(id: string): Promise<GuideState>;
  /** Empties `seen`: every tour shows again on its page's next visit. */
  reset(): Promise<GuideState>;
}
