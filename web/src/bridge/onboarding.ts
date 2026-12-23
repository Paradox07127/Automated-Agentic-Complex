// `onboarding` op of the bridge, re-exported by protocol.ts.

/** 1 角色, 2 对话, 3 声音, 4 完成. */
export type OnboardingStep = 1 | 2 | 3 | 4;

export interface OnboardingOps {
  /** Marks onboarding_done and closes the guide; `completed` (完成, not 跳过引导) opens 主页 and has her greet. Rejects when
   *  config.json cannot be written. */
  finish(completed: boolean): Promise<null>;
}
