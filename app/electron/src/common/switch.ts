// The character switch: the renderer shows her, then agentd speaks as her; one at a time, only the user's last choice kept.
import { detailOf, type Failure } from './c3.ts';
import type { AgentdApi } from './c6.ts';
import type { ErrorInput } from './error-record.ts';
import { i18n } from './i18n.ts';
import type { CharacterView } from './runtime.ts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';

/** A hello's character (with its `fallback` when it did not load the one it was launched with),
 *  the reply to an open `set_character`, one after its timeout, or the renderer of `id` failing before its hello. */
export type CharacterEvent =
  | { kind: 'current'; id: string; fallback?: Failure & { requested: string } }
  | { kind: 'changed'; id: string }
  | { kind: 'lateChanged'; id: string }
  | { kind: 'failed'; id: string; reason: string; detail?: string };

type Refused = { kind: 'rejected'; status: number; reason: string; detail?: string } | { kind: 'failed'; reason: string };
type SetResult = { kind: 'changed'; changed: boolean } | Refused;

export interface SwitchPorts {
  agentdRunning(): boolean;
  /** `POST /character`: brings agentd onto `current`. */
  setAgentdCharacter(id: string): Promise<SetResult>;
  /** agentd's `GET /state`: its `character`, null without one, `notLoaded` naming the one it was to start with; null itself when
   *  the read fails. */
  readAgentd(): Promise<{ character: string | null; notLoaded?: Failure & { id: string } } | null>;
  /** Sends `set_character`, with `reload` for the one shown, whose package changed; false without a handshaken avatar. */
  setCharacter(id: string, reload: boolean): boolean;
  /** Restarts the renderer as the remembered last character. */
  restartAvatar(id: string): void;
  /** Starts agentd again as the character the next launch takes. */
  restartAgentd(): void;
  /** `id` did not load at a start, as agentd (`byAgentd`) or the renderer found: tells the user and returns who the next launch
   *  takes, '' for no one, `id` itself when the failure is not her package's. */
  passOver(id: string, failure: Failure, byAgentd: boolean): string;
  /** The next renderer and agentd launch as `id`. */
  persist(id: string): boolean;
  /** The one persisted last, null before the first. */
  remembered(): string | null;
  /** False for a text-only character: no renderer runs for it. */
  renderable(id: string): boolean;
  known(id: string): boolean;
  log(line: string): void;
  /** Writes a `switch_failed` record to error.jsonl. */
  record(e: ErrorInput): void;
}

/** `reason` the failure's code (protocol/errors/errors.json), `detail` its original text. */
export interface SwitchFailure { target: string; stage: 'avatar' | 'commit'; reason: string; detail?: string }
/** `stage` null: the switch did not begin. */
export type SwitchOutcome = { kind: 'switched' } | { kind: 'failed'; stage: SwitchFailure['stage'] | null; reason: string; detail?: string } | { kind: 'superseded' }
  | { kind: 'noAvatar' };

export interface CharacterHold {
  switchOutcome(id: string): Promise<SwitchOutcome>;
  release(): void;
}

const heldFailure = (): SwitchOutcome => ({ kind: 'failed', stage: null, reason: 'failed', detail: i18n.t('appCommon:switchHeld') });

type Reply = { kind: 'changed' } | { kind: 'failed'; reason: string; detail?: string };
/** What a relaunch heard: the hello's character and fallback, or the renderer's failure before one (id null, also on timeout). */
type Hello = { id: string | null; fallback?: Failure & { requested: string }; failure?: Failure };

/** The ports that go to agentd. */
export function agentdSwitchPorts(agentd: Pick<AgentdApi, 'json'>):
  Pick<SwitchPorts, 'setAgentdCharacter' | 'readAgentd'> {
  return {
    setAgentdCharacter: async (id) => {
      try {
        const { status, body } = await agentd.json('POST', '/character', { id });
        if (status === 200 && typeof body?.changed === 'boolean') return { kind: 'changed', changed: body.changed };
        const detail = detailOf(body?.detail);
        return { kind: 'rejected', status, reason: typeof body?.error === 'string' ? body.error : '', ...(detail !== undefined && { detail }) };
      } catch (e) {
        return { kind: 'failed', reason: errorText(e) };
      }
    },
    readAgentd: async () => {
      try {
        const { status, body } = await agentd.json('GET', '/state');
        const character = status === 200 ? body?.character : undefined;
        if (character !== null && typeof character !== 'string') return null;
        const lost = asObject(body?.not_loaded), detail = detailOf(lost?.detail);
        return { character, ...(lost && { notLoaded: { id: String(lost.id), code: String(lost.code), ...(detail !== undefined && { detail }) } }) };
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
  /** Told `view` once after the sets of one tick. */
  onChange: (view: CharacterView) => void = () => {};
  private readonly ports: SwitchPorts;
  private readonly values: CharacterView = { current: null, shown: null, agentd: null, pending: null, switching: false, failure: null };
  private waiter: { id: string; resolve(r: Reply): void } | null = null;
  private helloWaiter: { id: string; resolve(hello: Hello): void; timer: ReturnType<typeof setTimeout> } | null = null;
  private idle: (() => void)[] = [];
  private telling = false;
  /** Set while agentd's character is unknown after a refused POST or a failed read: `next` posts `current` again once `timer` has run. */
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
    if (this.telling) return;
    this.telling = true;
    queueMicrotask(() => {
      this.telling = false;
      this.onChange(this.view);
    });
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
    if (this.busy) await this.settled();
    if (this.current === id) return { kind: 'switched' };
    if (this.failure?.target !== id) return { kind: 'superseded' };
    const { target: _target, ...failure } = this.failure;
    return { kind: 'failed', ...failure };
  }

  /** No avatar said hello (its renderer did not start or load): `id` is remembered and the renderer started again as it, whose
   *  hello makes it current and brings agentd onto it; a text-only one is current at once. */
  private unlinked(id: string): SwitchOutcome {
    if (!this.ports.known(id)) return { kind: 'noAvatar' };
    if (!this.ports.persist(id)) return { kind: 'failed', stage: 'avatar', reason: 'role_not_saved' };
    this.ports.restartAvatar(id);
    if (!this.ports.renderable(id)) {
      this.change({ current: id });
      this.next();
    }
    return { kind: 'switched' };
  }

  async agentdReady(): Promise<void> {
    const read = await this.ports.readAgentd();
    if (read === null) {
      this.ports.log('agentd character unknown: GET /state failed');
      this.setAgentd(null);
      this.reconcile = { refusals: 0, timer: null };
      return this.next();
    }
    if (read.notLoaded === undefined) return this.agentdReported(read.character);
    const { id, ...failure } = read.notLoaded;
    this.standIn(id, failure, true);
  }

  /** agentd speaks as `id` (null: unknown); a switch made while it was down only changed the picture. */
  agentdReported(id: string | null): void {
    this.setAgentd(id);
    if (this.current === null && id !== null && !this.ports.renderable(id)) this.change({ current: id });
    this.next();
  }

  /** `id`, the character to start with, does not load: the next one that does starts in her place. The user's choice stays the
   *  remembered one, so a repaired package comes back at the next start. */
  private standIn(id: string, failure: Failure, byAgentd: boolean): void {
    const known = this.failure?.target === id;
    if (known && !byAgentd) return;
    const next = this.ports.passOver(id, failure, byAgentd);
    if (next === id) return;
    if (next !== '' && byAgentd) this.ports.restartAgentd();
    if ((next !== '' || byAgentd) && !known && !this.busy && (this.current === null || this.current === id)) {
      this.emptied();
      this.ports.restartAvatar(next);
    }
    this.change({ failure: { target: id, stage: byAgentd ? 'commit' : 'avatar', ...reasonFrom(failure) } });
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
          this.standIn(f.requested, f, false);
        }
        this.heard({ id: event.id, fallback: event.fallback });
        this.next();
        break;
      case 'changed':
      case 'failed':
        if (event.kind === 'failed' && this.helloWaiter?.id === event.id) return this.heard({ id: null, failure: failureFrom(event) });
        if (this.waiter?.id !== event.id) {
          if (event.kind === 'failed' && !this.busy && this.current === null) this.standIn(event.id, failureFrom(event), false);
          return;
        }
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
    if (this.reconcile !== null ? this.reconcile.timer === null : agentd !== null && agentd !== current) this.begin(async () => { await this.bringAgentd(current); });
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

  /** The current character's package changed: she loads it where she stands. A renderer that cannot is started again. */
  async reload(): Promise<void> {
    while (this.busy) await this.settled();
    const id = this.current;
    if (id === null || !this.ports.renderable(id)) return;
    this.begin(async () => {
      const reply = await this.show(id, true);
      if (reply.kind === 'changed') return;
      this.ports.log(`character reload ${id}: ${reply.reason}; restarting the avatar`);
      if (reply.reason === 'not_connected') this.ports.restartAvatar(id);
      else {
        const failure = await this.relaunch(id);
        if (failure !== null) this.failed(id, id, 'avatar', failure);
      }
    });
    await this.settled();
  }

  private settled(): Promise<void> { return new Promise((r) => this.idle.push(r)); }

  /** The renderer shows `x` first: until she stands, and when she does not, agentd speaks as `o`. */
  private async run(o: string, x: string): Promise<void> {
    this.change({ failure: null });
    const kept = this.ports.remembered() ?? o; // another than `o` while `o` stands in for her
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
      if (relaunched && failure.code !== 'role_not_saved') this.goBack(o, kept);
      return;
    }
    if (this.ports.agentdRunning()) {
      const result = await this.bringAgentd(x);
      // agentd does not load her package: no later try will either.
      if (result.kind === 'rejected' && result.status === 400) {
        this.failed(o, x, 'commit', failureFrom(result));
        return relaunched ? this.goBack(o, kept) : this.restore(o);
      }
    }
    this.change({ current: x });
    this.ports.persist(x);
  }

  /** The renderer restarts as X, and its hello stands for the reply; null once X shows. */
  private async relaunch(x: string): Promise<Failure | null> {
    if (!this.ports.persist(x)) return { code: 'role_not_saved' };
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

  /** The renderer restarts as `o`, and `kept` is remembered again. */
  private goBack(o: string, kept: string): void {
    this.ports.persist(kept);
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
  private async bringAgentd(id: string): Promise<SetResult> {
    const result = await this.ports.setAgentdCharacter(id);
    this.ports.log(`agentd character=${id} ${text(result)}`);
    if (result.kind === 'changed') {
      this.setAgentd(id);
      return result;
    }
    const refusals = (this.reconcile?.refusals ?? 0) + 1;
    this.setAgentd(null);
    const reconcile: NonNullable<typeof this.reconcile> = { refusals, timer: setTimeout(() => {
      reconcile.timer = null;
      this.next();
    }, Math.min(AGENTD_RETRY.first * 2 ** (refusals - 1), AGENTD_RETRY.max)) };
    this.reconcile = reconcile;
    return result;
  }

  /** Puts the picture on `o`; restarts the renderer as `o` when that fails too. */
  private async restore(o: string): Promise<void> {
    const reply = await this.show(o);
    if (reply.kind === 'changed') return;
    this.ports.log(`character restore to ${o} failed: ${reply.reason}; restarting the avatar`);
    this.goBack(o, this.ports.remembered() ?? o);
  }

  /** Sends `set_character` and waits for the link's answer (reply, timeout or a lost connection). */
  private async show(id: string, reload = false): Promise<Reply> {
    if (!this.ports.setCharacter(id, reload)) return { kind: 'failed', reason: 'not_connected' };
    const reply = await new Promise<Reply>((resolve) => { this.waiter = { id, resolve }; });
    if (reply.kind === 'changed') this.change({ shown: id });
    return reply;
  }
}
