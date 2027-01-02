// What the renderer link hands agentd: her receipts, states, actions, motion requests, reactions, drags and garments as posts.
import type { Body, BodyAction, BodyState, ReactionTrigger } from '../../common/c3.ts';
import type { A2c } from '../../common/c3.generated.ts';

interface ForwardPorts {
  /** A C6 POST; status 0 when it could not be made. */
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** The hostlink log. */
  log(line: string): void;
  agentdRunning(): boolean;
  /** The character on screen, and the one agentd is known to run as. */
  characters(): { shown: string | null; agentd: string | null };
}

/** The receivers of HostLink's messages for agentd. */
export function agentdForwarding(o: ForwardPorts) {
  let stopped = false;
  /** Logs `what` when the answer is not `ok`. */
  const post = async (path: string, body: unknown, ok: number, what: string): Promise<void> => {
    if (stopped) return;
    const { status } = await o.post(path, body);
    if (status !== ok) o.log(`${what} status=${status}`);
  };
  // Receipts, states and actions reach agentd in the order she sent them.
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(send: () => T | Promise<T>): Promise<T> => {
    const sent = tail.then(send);
    tail = sent;
    return sent;
  };
  const queued = (path: string, body: unknown, ok: number, what: string) => void inOrder(() => post(path, body, ok, what));
  // The renderer link's latest body_state, which goes with her capabilities: the renderer sends one only when it changes.
  let latest: BodyState | null = null;
  // One more at each lost link: what a lost link's renderer sent no longer holds.
  let link = 0;
  /** In the order she sent it, unless its link is lost by then. */
  const ofLink = (path: string, body: unknown, what: string) => {
    const sentLink = link;
    void inOrder(() => (sentLink === link && o.agentdRunning() ? post(path, body, 204, what) : undefined));
  };
  /** agentd counts it for the character it runs as, so it goes nowhere once that is not the one touched. */
  const record = (kind: ReactionTrigger | 'drag' | 'splash' | 'spraying', more: { seconds?: number } = {}) => {
    const touched = o.characters().shown;
    void inOrder(() => {
      const { shown, agentd } = o.characters();
      return shown === touched && (agentd ?? touched) === touched
        ? post('/interaction/record', { kind, ...more }, 204, `record forward kind=${kind}`) : undefined;
    });
  };
  // How her clothes are, with nothing that happened to them: agentd keeps it in memory alone.
  let garments: Body<A2c['garments']> | null = null;
  let confirmed: string | null = null;
  /** agentd hears it only of the character it runs as. */
  const tellGarments = (m: Body<A2c['garments']>) => void inOrder(() => {
    const { shown, agentd } = o.characters();
    return o.agentdRunning() && m.character === shown && m.character === agentd ? post('/interaction/garments', m, 204, 'garments forward') : undefined;
  });
  return {
    onBehaviorReceipt: (m: Body<A2c['behavior_receipt']>) =>
      queued('/behavior/receipts', m, 200, `behavior receipt forward behavior_id=${m.behavior_id}`),
    onMotionState: (m: Body<A2c['motion_state']>) =>
      queued('/behavior/motion_state', m, 204, `motion_state forward behavior_id=${m.behavior_id} phase=${m.phase}`),
    onUnitState: (m: Body<A2c['unit_state']>) =>
      queued('/behavior/unit_states', m, 200, `unit_state forward behavior_id=${m.behavior_id} phase=${m.phase}`),
    onBodyState: (state: BodyState) => {
      latest = state;
      ofLink('/behavior/body_state', state, `body_state forward rev=${state.rev}`);
    },
    /** `put` after everything she sent before, with the link's latest body_state, null before its first. */
    withBodyState: <T>(put: (state: BodyState | null) => Promise<T>): Promise<T> => inOrder(() => put(latest)),
    linkLost: () => {
      latest = null;
      link += 1;
      if (garments) tellGarments({ ...garments, changes: [], held: null, off: [] });
      garments = null;
      ofLink('/behavior/body_state', null, 'body_state forward of a lost link');
    },
    onBodyAction: (m: BodyAction) => ofLink('/behavior/body_action', m, `body_action forward kind=${m.kind} phase=${m.phase}`),
    /** In the same order: agentd's stand-down starts before her user `started` and ends after it. */
    onUserPlay: (playing: boolean) => queued('/behavior/user_play', { playing }, 204, `user_play forward playing=${playing}`),
    /** Only this says whether a play went to its end: motion_state's `ended` is the same for one that was stopped. */
    onActionPlayed: ({ id, phase }: Body<A2c['action_played']>) =>
      queued('/behavior/action_played', { id, phase }, 204, `action_played forward phase=${phase}`),
    onMotionRequest: (m: Body<A2c['motion_request']>) => {
      void post('/motions/generate', m, 202, `motion request forward request_id=${m.request_id}`);
    },
    onReaction: record,
    onSpray: (kind: 'splash' | 'spraying', seconds: number) => record(kind, { seconds }),
    onDragBegin: () => record('drag'),
    onGarments: (m: Body<A2c['garments']>) => {
      garments = { ...m, changes: [] };
      tellGarments(m);
    },
    agentdReady: () => { confirmed = null; },
    /** agentd runs as `id` from now on: it hears how the garments her renderer told of before then are. */
    agentdCharacter: (id: string | null) => {
      if (id === confirmed) return;
      confirmed = id;
      if (garments?.character === id) tellGarments(garments);
    },
    stop: () => {
      stopped = true;
    },
  };
}
