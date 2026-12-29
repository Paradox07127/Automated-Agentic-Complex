// Fixture ids in agentd's formats, under the prototype's short names. Demos and tests import these; never write the ids out.

/** Work ids (`/work`): her background jobs, 32 hex. */
export const T1 = '1a7e0c9d2b3f4a5e8c6d7b0a9f1e2d31';
export const T3 = '3c9e2a1f0b8d4c7e6a5f4e3d2c1b0a93';
export const T4 = '4d0f3b2a1c9e5d8f7b6a5f4e3d2c1b04';
export const T6 = '6f2b5d4c3e1a7f0b9d8c7b6a5f4e3d26';
export const T9 = '9a5c7e1d4b0f4c2e8d6a3b9f7e5c1d29';

/** Coding work dispatched from a card, whose request_id is its id. */
export const T2 = '2b8f1d0c7e6a5f42';
export const T7 = '7e3a9c1b5d2f8a47';
export const T8 = '8f4b0d2c6e3a9b58';

/** External sessions (display_session `<source>:<session id>`). */
export const S_5E10 = 'claude:5e10c3a2-7b9d-4f1e-8a6c-2d4e6f8a0b1c';
export const S_9A41 = 'codex:9a41b7e2-3c5d-4e6f-9a0b-1c2d3e4f5a6b';
export const S_D0C2 = 'claude:d0c24f6a-8b1c-4d3e-9f5a-7b9c1d3e5f70';

/** More of the user's own, listed only on 会话. */
export const S_ASKS = 'claude:7a20e4b1-0c3d-4a5b-8c6d-9e0f1a2b3c4d';
export const S_WRITES = 'codex:0b8d2f4e-6a1c-4e7b-9d3f-5a7c9e1b3d50';
export const S_QUIET = 'codex:4c6e8a0b-2d4f-4b6d-8f0a-1c3e5a7b9d20';
export const S_BROKE = 'claude:b3d5f7a9-1c2e-4f6a-8b0d-3e5a7c9f1b40';
export const S_UNNAMED = 'codex:e1f3a5b7-9d0c-4b2e-a4f6-8c0e2a4b6d70';
export const S_FRESH = 'claude:c9e1b3d5-7f0a-4c2e-b4d6-0f2a4c6e8b90';

/** Own coding session of T2 (`own:<12hex>`); its approval cards carry this id as session_id and display_session. */
export const S_C07A = 'own:c07a1b2c3d4e';

/** `/approvals` request ids (16 hex). */
export const A1 = 'a1e5c7b9d0f2a4c6';
export const A2 = 'a2f6d8c0e1b3a5d7';
export const A3 = 'a3a7e9d1f2c4b6e8';

/** `/agent/interactions` request ids (32 hex). */
export const Q1 = 'b1c2d3e4f5a60718293a4b5c6d7e8f90';

export const C1 = 'c1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d1';
export const C2 = 'c2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c2';
export const C3 = 'c3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d3';
export const C4 = 'c4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e4';
export const C5 = 'c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f5';
export const C6 = 'c6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a6';
export const C7 = 'c7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b7';
export const C8 = 'c8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c8';

/** Today's episodes (int ids; the domain keeps `String(id)`). */
export const E1 = 1201;
export const E2 = 1202;
export const E3 = 1203;
export const E4 = 1204;
export const E5 = 1205;

/** `?demo=code-ended`: two more coding tasks, one done, one that failed. */
export const CODE_DONE = '1b2c3d4e5f6a7b81';
export const CODE_FAILED = '2c3d4e5f6a7b8c92';

/** Fact id in agentd's 32-hex form for a fixture key (`a3` → `f31a3…`). */
export const v31Id = (key: string) => `f31${key}`.padEnd(32, '0');
export const F1 = v31Id('c1');
export const F4 = v31Id('c3');

export const CHARACTER = 'si';
