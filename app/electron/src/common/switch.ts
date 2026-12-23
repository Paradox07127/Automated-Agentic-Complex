// The character switch: agentd's prepare, one `set_character`, agentd's commit; one at a time, only the user's last choice kept.
import { detailOf, type Failure } from './c3.ts';
import type { AgentdApi } from './c6.ts';
import type { ErrorInput } from './error-record.ts';
import { i18n } from './i18n.ts';
import type { CharacterView } from './runtime.ts';
import { sleep } from './sleep.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

/** A hello's character (with its `fallback` when it did not load the one it was launched with),
 *  the reply to an open `set_character`, one after its timeout, or the renderer of `id` failing before its hello. */
export type CharacterEvent =
  | { kind: 'current'; id: string; fallback?: Failure & { requested: string } }
  | { kind: 'changed'; id: string }
  | { kind: 'lateChanged'; id: string }
  | { kind: 'failed'; id: string; reason: string; detail?: string };

type Refused = { kind: 'rejected'; status: number; reason: string; detail?: string } | { kind: 'failed'; reason: string };
type PrepareResult = { kind: 'prepared'; switchId: string } | Refused;
type CommitResult = { kind: 'committed' } | Refused;
type AbortResult = { kind: 'aborted' } | { kind: 'alreadyCommitted' } | Refused;
type SetResult = { kind: 'changed'; changed: boolean } | Refused;

export interface SwitchPorts {
  agentdRunning(): boolean;
  prepare(id: string): Promise<PrepareResult>;
  commit(switchId: string): Promise<CommitResult>;
  abort(switchId: string): Promise<AbortResult>;
  /** `POST /character`: brings agentd onto `current`. */
  setAgentdCharacter(id: string): Promise<SetResult>;
  /** agentd's `GET /state`: its `character`, null without one (an empty library); null itself when the read fails. */
  readAgentd(): Promise<{ character: string | null } | null>;
  /** Sends `set_character`; false without a handshaken avatar. */
  setCharacter(id: string): boolean;
  /** Restarts the renderer as the remembered last character. */
  restartAvatar(id: string): void;
  /** The next renderer and agentd launch as `id`. */
  persist(id: string): void;
  /** False for a text-only character: no renderer runs for it. */
  renderable(id: string): boolean;
  known(id: string): boolean;
  log(line: string): void;
  /** Writes a `switch_failed` record to error.jsonl. */
  record(e: ErrorInput): void;
}

/** `reason` the failure's code (protocol/errors/errors.json), `detail` its original text. */
export interface SwitchFailure { target: string; stage: 'prepare' | 'avatar' | 'commit'; reason: string; detail?: string }
export type SwitchOutcome = { kind: 'switched' } | { kind: 'failed'; stage: string; reason: string; detail?: string } | { kind: 'superseded' }
  | { kind: 'noAvatar' };

export interface CharacterHold {
  switchOutcome(id: string): Promise<SwitchOutcome>;
  release(): void;
}

const heldFailure = (): SwitchOutcome => ({ kind: 'failed', stage: 'prepare', reason: 'failed', detail: i18n.t('appCommon:switchHeld') });

type Reply = { kind: 'changed' } | { kind: 'failed'; reason: string; detail?: string };
/** What a relaunch heard: the hello's character and fallback, or the renderer's failure before one (id null, also on timeout). */
type Hello = { id: string | null; fallback?: Failure & { requested: string }; failure?: Failure };

/** The ports that go to agentd. */
export function agentdSwitchPorts(agentd: Pick<AgentdApi, 'json'>):
  Pick<SwitchPorts, 'prepare' | 'commit' | 'abort' | 'setAgentdCharacter' | 'readAgentd'> {
  /** What `done` makes of a 200's body; without it the answer is a refusal. */
  const post = async <T>(path: string, json: unknown, done: (body: Record<string, unknown>) => T | false): Promise<T | Refused> => {
    try {
      const { status, body } = await agentd.json('POST', path, json);
      const detail = detailOf(body?.detail);
      return status === 200 && done(body ?? {}) || { kind: 'rejected', status, reason: typeof body?.error === 'string' ? body.error : '',
        ...(detail !== undefined && { detail }) };
    } catch (e) {
      return { kind: 'failed', reason: errorText(e) };
    }
  };
  return {
    prepare: (id) => post('/character/prepare', { id }, (b) => typeof b.switch_id === 'string' && { kind: 'prepared', switchId: b.switch_id }),
    commit: (switchId) => post('/character/commit', { switch_id: switchId }, () => ({ kind: 'committed' })),
    abort: async (switchId) => {
      const r = await post('/character/abort', { switch_id: switchId }, () => ({ kind: 'aborted' as const }));
      return r.kind === 'rejected' && r.status === 409 && r.reason === 'committed' ? { kind: 'alreadyCommitted' } : r;
    },
    setAgentdCharacter: (id) => post('/character', { id }, (b) => typeof b.changed === 'boolean' && { kind: 'changed', changed: b.changed }),
    readAgentd: async () => {
      try {
        const { status, body } = await agentd.json('GET', '/state');
        const character = status === 200 ? body?.character : undefined;
        return character === null || typeof character === 'string' ? { character } : null;
      } catch {
        return null;
      }
    },
  };
}

const text = (r: { kind: string; reason?: string; status?: number; detail?: string }) =>
  `${r.kind}${r.status !== undefined ? ` ${r.status}` : ''}${r.reason !== undefined ? ` ${r.reason}` : ''}${r.detail !== undefined ? `: ${r.detail}` : ''}`;
const failureText = (f: Failure) => `${f.code}${f.detail !== undefined ? `: ${f.detail}` : ''}`;
const failureFrom = ({ reason, detail }: { reason: string; detail?: string }): Failure => ({ code: reason, ...(detail !== undefined && { detail }) });
const reasonFrom = ({ code, detail }: Failure) => ({ reason: code, ...(detail !== undefined && { detail }) });
/** GET /state fails until agentd writes ui-runtime.json; ms between tries. */
const READ_STATE = { retry: 500, attempts: 20 };
/** ms before a refused `POST /character` is tried again, doubled per refusal up to `max`. */
const AGENTD_RETRY = { first: 1000, max: 30_000 };

export class CharacterSwitch {
  /** Seconds a renderer started for a switch from a text-only character has to say hello. */
  helloTimeout = 60;
  private toolHold = false;
  private packageHold: CharacterHold | null = null;
  /** While true, external choices are dropped during a package change or motion import. */
  get held(): boolean { return this.toolHold || this.packageHold !== null; }
  set held(value: boolean) { this.toolHold = value; }
  /** Told `view` at every set of current, failure, busy, shown, pending and agentd. */
  onChange: (view: CharacterView) => void = () => {};
  private readonly ports: SwitchPorts;
  private readonly values: CharacterView = { current: null, shown: null, agentd: null, pending: null, switching: false, failure: null };
  private waiter: { id: string; resolve(r: Reply): void } | null = null;
  private helloWaiter: { id: string; resolve(hello: Hello): void; timer: ReturnType<typeof setTimeout> } | null = null;
  private idle: (() => void)[] = [];
  /** Set while agentd's character is unknown after a refused POST: `next` posts `current` again once `timer` has run. */
  private reconcile: { refusals: number; timer: ReturnType<typeof setTimeout> | null } | null = null;

  constructor(ports: SwitchPorts) {
    this.ports = ports;
  }

  /** The character agentd and the shell agree on; null before the avatar's first hello. */
  get current(): string | null { return this.values.current; }
  get failure(): SwitchFailure | null { return this.values.failure; }
  get busy(): boolean { return this.values.switching; }
  get view(): CharacterView { return { ...this.values }; }

  /** The last character agentd confirmed; null while unknown (not reported yet, or the last POST failed). */
  private setAgentd(id: string | null): void {
    clearTimeout(this.reconcile?.timer ?? undefined);
    this.reconcile = null;
    this.change({ agentd: id });
  }

  private change(set: Partial<CharacterView>): void {
    Object.assign(this.values, set);
    this.onChange(this.view);
  }

  /** The library's last character was uninstalled: none is current, shown or agentd's until a new one says hello. */
  emptied(): void {
    this.setAgentd(null);
    this.change({ current: null, shown: null, pending: null, failure: null });
  }

  /** Reserves the current selection through a package operation and its own prerequisite switch. */
  hold(): CharacterHold | null {
    if (this.held || this.busy) return null;
    const hold: CharacterHold = {
      switchOutcome: (id) => this.ownsHold(hold) ? this.chooseOutcome(id) : Promise.resolve(heldFailure()),
      release: () => { if (this.ownsHold(hold)) this.packageHold = null; },
    };
    this.packageHold = hold;
    return hold;
  }

  ownsHold(hold: CharacterHold): boolean { return this.packageHold === hold; }

  /** The user picked `id`. */
  select(id: string): void {
    if (this.current === null) return this.ports.log(`character switch to ${id} ignored: no avatar hello yet`);
    if (this.held) return this.ports.log(`character switch to ${id} ignored: a motion import is running`);
    this.choose(id);
  }

  private choose(id: string): void {
    this.change({ pending: id });
    this.next();
  }

  /** `character.switchTo`: waits for the transaction; what became of `id`. */
  async switchOutcome(id: string): Promise<SwitchOutcome> {
    if (this.held) return heldFailure();
    return this.chooseOutcome(id);
  }

  private async chooseOutcome(id: string): Promise<SwitchOutcome> {
    if (this.current === null) return this.unlinked(id);
    this.choose(id);
    if (this.busy) await new Promise<void>((r) => this.idle.push(r));
    if (this.current === id) return { kind: 'switched' };
    if (this.failure?.target !== id) return { kind: 'superseded' };
    const { target: _target, ...failure } = this.failure;
    return { kind: 'failed', ...failure };
  }

  /** No avatar said hello (its renderer did not start or load): `id` is remembered and the renderer started again as it, whose
   *  hello makes it current and brings agentd onto it; a text-only one is current at once. */
  private unlinked(id: string): SwitchOutcome {
    if (!this.ports.known(id)) return { kind: 'noAvatar' };
    this.ports.persist(id);
    this.ports.restartAvatar(id);
    if (!this.ports.renderable(id)) {
      this.change({ current: id });
      this.next();
    }
    return { kind: 'switched' };
  }

  async agentdReady(): Promise<void> {
    for (let attempt = 0; attempt < READ_STATE.attempts; attempt++) {
      if (attempt > 0) await sleep(READ_STATE.retry);
      const read = await this.ports.readAgentd();
      if (read !== null) return this.agentdReported(read.character);
    }
    this.ports.log('agentd character unknown: GET /state failed for 10 s');
  }

  /** agentd speaks as `id` (null: unknown); a switch made while it was down only changed the picture. */
  agentdReported(id: string | null): void {
    this.setAgentd(id);
    if (this.current === null && id !== null && !this.ports.renderable(id)) this.change({ current: id });
    this.next();
  }

  /** Every character event of the host link. */
  avatar(event: CharacterEvent): void {
    switch (event.kind) {
      case 'current':
        // The avatar's hello is the current character.
        this.change({ shown: event.id, ...(!this.busy && { current: event.id }) });
        if (!this.busy && this.helloWaiter === null && event.fallback !== undefined) {
          const f = event.fallback;
          this.ports.log(`character ${f.requested} did not load at launch, ${event.id} shown instead: ${failureText(f)}`);
          this.change({ failure: { target: f.requested, stage: 'avatar', ...reasonFrom(f) } });
        }
        this.heard({ id: event.id, fallback: event.fallback });
        this.next();
        break;
      case 'changed':
      case 'failed':
        if (event.kind === 'failed' && this.helloWaiter?.id === event.id) return this.heard({ id: null, failure: failureFrom(event) });
        if (this.waiter?.id !== event.id) return;
        this.waiter.resolve(event);
        this.waiter = null;
        break;
      case 'lateChanged':
        this.change({ shown: event.id });
        this.next();
        break;
    }
  }

  /** Starts the kept choice, or puts the picture back on `current` when the avatar shows another character. */
  private next(): void {
    const { current, pending, shown, agentd } = this.values;
    if (this.busy || current === null) return;
    if (pending !== null) {
      this.change({ pending: null });
      if (pending !== current) return this.begin(() => this.run(current, pending));
    }
    if (shown !== null && shown !== current && this.ports.renderable(current)) return this.begin(() => this.restore(current));
    if (!this.ports.agentdRunning()) return;
    if (this.reconcile !== null ? this.reconcile.timer === null : agentd !== null && agentd !== current) this.begin(() => this.bringAgentd(current));
  }

  private begin(body: () => Promise<void>): void {
    this.change({ switching: true });
    void (async () => {
      try {
        await body();
      } finally {
        this.change({ switching: false });
        this.next();
        if (!this.busy) for (const resolve of this.idle.splice(0)) resolve();
      }
    })();
  }

  /** Prepare, avatar switch, commit; abort or restore on failure. */
  private async run(o: string, x: string): Promise<void> {
    let switchId: string | null = null;
    this.change({ failure: null });
    if (this.ports.agentdRunning()) {
      const prepared = await this.ports.prepare(x);
      if (prepared.kind === 'prepared') switchId = prepared.switchId;
      else if (prepared.kind === 'rejected' && prepared.status === 409 && prepared.reason === 'same_character') this.setAgentd(x);
      else {
        this.ports.log(`character prepare ${x}: ${text(prepared)}`);
        return this.failed(o, x, 'prepare', failureFrom(prepared));
      }
    }
    // A text-only character has no renderer to answer.
    let relaunched = !this.ports.renderable(o) || !this.ports.renderable(x), failure: Failure | null = null;
    if (!relaunched) {
      const reply = await this.show(x);
      // efw takes its characters as launch arguments, so one imported after it started is known only to a new renderer; one
      // no longer linked is started again as `x`.
      relaunched = reply.kind === 'failed' && (reply.reason === 'not_connected' || reply.reason === 'unknown_character' && this.ports.known(x));
      if (reply.kind === 'failed') failure = failureFrom(reply);
    }
    if (relaunched) failure = await this.relaunch(x);
    if (failure !== null) {
      this.ports.log(`character switch ${o} -> ${x} failed on the avatar: ${failureText(failure)}`);
      this.failed(o, x, 'avatar', failure);
      if (switchId !== null) await this.abort(switchId);
      if (relaunched) this.goBack(o);
      return;
    }
    if (switchId !== null) {
      const refused = await this.commit(switchId);
      // Abort before the picture goes back: 409 `committed` means agentd already speaks as X, so X stays.
      if (refused !== null && (await this.abort(switchId)).kind !== 'alreadyCommitted') {
        this.failed(o, x, 'commit', refused);
        return relaunched ? this.goBack(o) : this.restore(o);
      }
      this.setAgentd(x);
    }
    this.change({ current: x });
    this.ports.persist(x);
  }

  private async abort(switchId: string): Promise<AbortResult> {
    const aborted = await this.ports.abort(switchId);
    this.ports.log(`character abort ${switchId}: ${text(aborted)}`);
    return aborted;
  }

  /** The renderer restarts as X, and its hello stands for the reply; null once X shows. */
  private async relaunch(x: string): Promise<Failure | null> {
    this.ports.persist(x);
    if (!this.ports.renderable(x)) {
      this.ports.restartAvatar(x);
      return null;
    }
    const hello = await this.launch(x);
    if (hello.id === x) return null;
    if (hello.id === null) return hello.failure ?? { code: 'switch_timeout', detail: `no hello within ${this.helloTimeout} s` };
    if (hello.fallback?.requested !== x) return { code: 'wrong_character', detail: `hello character ${hello.id}` };
    const { requested: _requested, ...failure } = hello.fallback;
    return failure;
  }

  /** The renderer restarts as `o`. */
  private goBack(o: string): void {
    this.ports.persist(o);
    this.change({ shown: o });
    this.ports.restartAvatar(o);
  }

  /** Restarts the renderer as `id` and waits for its hello; id null when none comes within `helloTimeout` or the renderer
   *  fails before it. */
  private launch(id: string): Promise<Hello> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.heard({ id: null }), this.helloTimeout * 1000);
      this.helloWaiter = { id, resolve, timer };
      this.ports.restartAvatar(id);
    });
  }

  private heard(hello: Hello): void {
    const w = this.helloWaiter;
    if (w === null) return;
    this.helloWaiter = null;
    clearTimeout(w.timer);
    w.resolve(hello);
  }

  /** The switch from `o` to `x` failed at `stage`: kept for `switchOutcome` and recorded as `switch_failed`. */
  private failed(o: string, x: string, stage: SwitchFailure['stage'], failure: Failure): void {
    this.change({ failure: { target: x, stage, ...reasonFrom(failure) } });
    this.ports.record({ component: 'shell', ...failure, code: 'switch_failed', message: `${o} -> ${x} ${failure.code}` });
  }

  /** A refusal leaves agentd's character unknown until a later POST, or agentd's report, settles it. */
  private async bringAgentd(id: string): Promise<void> {
    const result = await this.ports.setAgentdCharacter(id);
    this.ports.log(`agentd character=${id} ${text(result)}`);
    if (result.kind === 'changed') return this.setAgentd(id);
    const refusals = (this.reconcile?.refusals ?? 0) + 1;
    this.setAgentd(null);
    const reconcile: NonNullable<typeof this.reconcile> = { refusals, timer: setTimeout(() => {
      reconcile.timer = null;
      this.next();
    }, Math.min(AGENTD_RETRY.first * 2 ** (refusals - 1), AGENTD_RETRY.max)) };
    this.reconcile = reconcile;
  }

  /** Tried once more with the same switch id; null when committed, else the last refusal. */
  private async commit(switchId: string): Promise<Failure | null> {
    let refused: Failure = { code: '' };
    for (let i = 0; i < 2; i++) {
      const result = await this.ports.commit(switchId);
      if (result.kind === 'committed') return null;
      refused = failureFrom(result);
      this.ports.log(`character commit ${switchId}: ${text(result)}`);
    }
    return refused;
  }

  /** Puts the picture on `o`; restarts the renderer as `o` when that fails too. */
  private async restore(o: string): Promise<void> {
    const reply = await this.show(o);
    if (reply.kind === 'changed') return;
    this.ports.log(`character restore to ${o} failed: ${reply.reason}; restarting the avatar`);
    this.goBack(o);
  }

  /** Sends `set_character` and waits for the link's answer (reply, timeout or a lost connection). */
  private async show(id: string): Promise<Reply> {
    if (!this.ports.setCharacter(id)) return { kind: 'failed', reason: 'not_connected' };
    const reply = await new Promise<Reply>((resolve) => { this.waiter = { id, resolve }; });
    if (reply.kind === 'changed') this.change({ shown: id });
    return reply;
  }
}
