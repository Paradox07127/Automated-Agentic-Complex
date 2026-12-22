// The character switch: agentd's prepare, one `set_character`,
// agentd's commit; one transaction at a time, only the user's last choice kept, and agentd brought back onto the current
// character once it is up. `switchOutcome` is `character.switchTo`'s answer.
import { detailOf, type Failure } from './c3.ts';
import type { AgentdApi } from './c6.ts';
import type { ErrorInput } from './error-record.ts';
import { i18n } from './i18n.ts';
import type { CharacterView } from './runtime.ts';
import { sleep } from './sleep.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

/** HostLink's CharacterEvent: a hello's character (with its `fallback` when it did not load the one it was launched with),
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
export type SetResult = { kind: 'changed'; changed: boolean } | Refused;

export interface SwitchPorts {
  agentdRunning(): boolean;
  prepare(id: string): Promise<PrepareResult>;
  commit(switchId: string): Promise<CommitResult>;
  abort(switchId: string): Promise<AbortResult>;
  /** The old `POST /character`: for an agentd without the prepare route, and to bring agentd onto `current`. */
  setAgentdCharacter(id: string): Promise<SetResult>;
  /** agentd's `GET /state`: its `character`, null without one (an empty library); null itself when the read fails. */
  readAgentd(): Promise<{ character: string | null } | null>;
  /** Sends `set_character`; false without a handshaken avatar. */
  setCharacter(id: string): boolean;
  /** Restarts the renderer as the remembered last character. */
  restartAvatar(id: string): void;
  /** Remembers the last character, which the next renderer and agentd launch with. */
  persist(id: string): void;
  /** False for a text-only character: no renderer runs for it. */
  renderable(id: string): boolean;
  /** True for a character of the current roster. */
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

const heldFailure = (): SwitchOutcome => ({ kind: 'failed', stage: 'prepare', reason: i18n.t('appCommon:switchHeld') });

type Reply = { kind: 'changed'; id: string } | { kind: 'failed'; id: string; reason: string; detail?: string };
/** What a relaunch heard: the hello's character and fallback, or the renderer's failure before one (id null, also on timeout). */
type Hello = { id: string | null; fallback?: Failure & { requested: string }; failure?: Failure };

/** The ports that go to agentd. */
export function agentdSwitchPorts(agentd: Pick<AgentdApi, 'json'>):
  Pick<SwitchPorts, 'prepare' | 'commit' | 'abort' | 'setAgentdCharacter' | 'readAgentd'> {
  const post = (path: string, json: unknown) => agentd.json('POST', path, json);
  const error = (body: Record<string, unknown> | null) => (typeof body?.error === 'string' ? body.error : '');
  const rejected = (status: number, body: Record<string, unknown> | null) => {
    const detail = detailOf(body?.detail);
    return { kind: 'rejected' as const, status, reason: error(body), ...(detail !== undefined && { detail }) };
  };
  const failed = (e: unknown) => ({ kind: 'failed' as const, reason: errorText(e) });
  return {
    prepare: async (id) => {
      try {
        const { status, body } = await post('/character/prepare', { id });
        if (status === 200 && typeof body?.switch_id === 'string') return { kind: 'prepared', switchId: body.switch_id };
        return rejected(status, body);
      } catch (e) { return failed(e); }
    },
    commit: async (switchId) => {
      try {
        const { status, body } = await post('/character/commit', { switch_id: switchId });
        return status === 200 ? { kind: 'committed' } : rejected(status, body);
      } catch (e) { return failed(e); }
    },
    abort: async (switchId) => {
      try {
        const { status, body } = await post('/character/abort', { switch_id: switchId });
        if (status === 200) return { kind: 'aborted' };
        return status === 409 && error(body) === 'committed' ? { kind: 'alreadyCommitted' } : { kind: 'rejected', status, reason: error(body) };
      } catch (e) { return failed(e); }
    },
    setAgentdCharacter: async (id) => {
      try {
        const { status, body } = await post('/character', { id });
        if (status === 200 && typeof body?.changed === 'boolean') return { kind: 'changed', changed: body.changed };
        return { kind: 'rejected', status, reason: error(body) };
      } catch (e) { return failed(e); }
    },
    readAgentd: async () => {
      try {
        const reply = await agentd.json('GET', '/state');
        if (reply.status !== 200 || reply.body === null) return null;
        const character = reply.body.character;
        if (character === null) return { character: null };
        return typeof character === 'string' ? { character } : null;
      } catch {
        return null;
      }
    },
  };
}

const text = (r: { kind: string; reason?: string; status?: number; detail?: string }) =>
  `${r.kind}${r.status !== undefined ? ` ${r.status}` : ''}${r.reason !== undefined ? ` ${r.reason}` : ''}${r.detail !== undefined ? `: ${r.detail}` : ''}`;
const failureText = (f: Failure) => `${f.code}${f.detail !== undefined ? `: ${f.detail}` : ''}`;

export class CharacterSwitch {
  /** Seconds a renderer started for a switch from a text-only character has to say hello. */
  helloTimeout = 60;
  /** GET /state fails until agentd writes ui-runtime.json; tried every 0.5 s for 10 s. */
  readRetry = 0.5;
  readAttempts = 20;
  /** Seconds before a refused `POST /character` is tried again, doubled per refusal up to `agentdRetryMax`. */
  agentdRetry = 1;
  agentdRetryMax = 30;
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
  private set current(id: string | null) { this.change({ current: id }); }
  get failure(): SwitchFailure | null { return this.values.failure; }
  private set failure(failure: SwitchFailure | null) { this.change({ failure }); }
  get busy(): boolean { return this.values.switching; }
  private set busy(busy: boolean) { this.change({ switching: busy }); }
  /** The user's last choice made while busy. */
  get pending(): string | null { return this.values.pending; }
  private set pending(id: string | null) { this.change({ pending: id }); }
  /** The last character agentd confirmed; null while unknown (not reported yet, or the last POST failed). */
  get agentd(): string | null { return this.values.agentd; }
  private set agentd(id: string | null) {
    if (this.reconcile !== null) clearTimeout(this.reconcile.timer ?? undefined);
    this.reconcile = null;
    this.change({ agentd: id });
  }
  get view(): CharacterView { return { ...this.values }; }

  /** The character the avatar shows, from its last hello or reply. */
  private get shown(): string | null { return this.values.shown; }
  private set shown(id: string | null) { this.change({ shown: id }); }

  /** Told on every set, changed or not. */
  private change(set: Partial<CharacterView>): void {
    Object.assign(this.values, set);
    this.onChange(this.view);
  }

  /** The library's last character was uninstalled: none is current, shown or agentd's until a new one says hello. */
  emptied(): void {
    this.agentd = null;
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
    this.pending = id;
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
    const failure = this.failure?.target === id ? this.failure : null;
    return failure ? { kind: 'failed', stage: failure.stage, reason: failure.reason, ...(failure.detail !== undefined && { detail: failure.detail }) }
      : { kind: 'superseded' };
  }

  /** No avatar said hello (its renderer did not start or load): `id` is remembered and the renderer started again as it, whose
   *  hello makes it current and brings agentd onto it; a text-only one is current at once. */
  private unlinked(id: string): SwitchOutcome {
    if (!this.ports.known(id)) return { kind: 'noAvatar' };
    this.ports.persist(id);
    this.ports.restartAvatar(id);
    if (!this.ports.renderable(id)) {
      this.current = id;
      this.next();
    }
    return { kind: 'switched' };
  }

  /** agentd is ready: reads its character, again every `readRetry` while the read fails. */
  async agentdReady(): Promise<void> {
    for (let attempt = 1; attempt <= this.readAttempts; attempt++) {
      const read = await this.ports.readAgentd();
      if (read !== null) return this.agentdReported(read.character);
      if (attempt < this.readAttempts) await sleep(this.readRetry * 1000);
    }
    this.ports.log('agentd character unknown: GET /state failed for 10 s');
  }

  /** agentd speaks as `id` (null: unknown); a switch made while it was down only changed the picture. */
  agentdReported(id: string | null): void {
    this.agentd = id;
    if (this.current === null && id !== null && !this.ports.renderable(id)) this.current = id;
    this.next();
  }

  /** Every character event of the host link. */
  avatar(event: CharacterEvent): void {
    switch (event.kind) {
      case 'current':
        // The avatar's hello is the current character.
        this.shown = event.id;
        if (!this.busy) this.current = event.id;
        if (!this.busy && this.helloWaiter === null && event.fallback !== undefined) {
          const f = event.fallback;
          this.ports.log(`character ${f.requested} did not load at launch, ${event.id} shown instead: ${f.code}${f.detail !== undefined ? `: ${f.detail}` : ''}`);
          this.failure = { target: f.requested, stage: 'avatar', reason: f.code, ...(f.detail !== undefined && { detail: f.detail }) };
        }
        this.heard({ id: event.id, ...(event.fallback !== undefined && { fallback: event.fallback }) });
        this.next();
        break;
      case 'changed':
      case 'failed': {
        if (event.kind === 'failed' && this.helloWaiter?.id === event.id) {
          return this.heard({ id: null, failure: { code: event.reason, ...(event.detail !== undefined && { detail: event.detail }) } });
        }
        const w = this.waiter;
        if (w === null || w.id !== event.id) return;
        this.waiter = null;
        w.resolve(event);
        break;
      }
      case 'lateChanged':
        this.shown = event.id;
        this.next();
        break;
    }
  }

  /** Starts the kept choice, or puts the picture back on `current` when the avatar shows another character. */
  private next(): void {
    const current = this.current;
    if (this.busy || current === null) return;
    if (this.pending !== null) {
      const target = this.pending;
      this.pending = null;
      if (target !== current) return this.begin(() => this.run(current, target));
    }
    if (this.shown !== null && this.shown !== current && this.ports.renderable(current)) return this.begin(() => this.restore(current));
    if (!this.ports.agentdRunning()) return;
    if (this.reconcile !== null ? this.reconcile.timer === null : this.agentd !== null && this.agentd !== current) this.begin(() => this.setAgentd(current));
  }

  private begin(body: () => Promise<void>): void {
    this.busy = true;
    void (async () => {
      try {
        await body();
      } finally {
        this.busy = false;
        this.next();
        if (!this.busy) for (const resolve of this.idle.splice(0)) resolve();
      }
    })();
  }

  /** Prepare, avatar switch, commit; abort or restore on failure. */
  private async run(o: string, x: string): Promise<void> {
    let switchId: string | null = null;
    this.failure = null;
    if (this.ports.agentdRunning()) {
      const prepared = await this.ports.prepare(x);
      if (prepared.kind === 'prepared') switchId = prepared.switchId;
      else if (prepared.kind === 'rejected' && prepared.status === 409 && prepared.reason === 'same_character') this.agentd = x;
      else {
        this.ports.log(`character prepare ${x}: ${text(prepared)}`);
        return this.failed(o, x, 'prepare', { code: prepared.reason, ...('detail' in prepared && prepared.detail !== undefined && { detail: prepared.detail }) });
      }
    }
    if (!this.ports.renderable(o) || !this.ports.renderable(x)) return this.relaunch(o, x, switchId);
    const reply = await this.show(x);
    // efw takes its characters as launch arguments, so one imported after it started is known only to a new renderer; one
    // no longer linked is started again as `x`.
    if (reply.kind === 'failed' && (reply.reason === 'not_connected' || reply.reason === 'unknown_character' && this.ports.known(x))) {
      return this.relaunch(o, x, switchId);
    }
    if (reply.kind !== 'changed') {
      const failure = { code: reply.reason, ...(reply.detail !== undefined && { detail: reply.detail }) };
      this.ports.log(`character switch ${o} -> ${x} failed on the avatar: ${failureText(failure)}`);
      this.failed(o, x, 'avatar', failure);
      if (switchId !== null) this.ports.log(`character abort ${switchId}: ${text(await this.ports.abort(switchId))}`);
      return;
    }
    if (switchId !== null) {
      const refused = await this.commit(switchId);
      if (refused !== null) {
        // Abort before the picture goes back: 409 `committed` means agentd already speaks as X, so X stays.
        const aborted = await this.ports.abort(switchId);
        this.ports.log(`character abort ${switchId}: ${text(aborted)}`);
        if (aborted.kind !== 'alreadyCommitted') {
          this.failed(o, x, 'commit', refused);
          return this.restore(o);
        }
      }
      this.agentd = x;
    }
    this.current = x;
    this.ports.persist(x);
  }

  /** The switch when O or X is text-only: the renderer restarts as X, and its hello stands for the reply. */
  private async relaunch(o: string, x: string, switchId: string | null): Promise<void> {
    const avatar = this.ports.renderable(o) || this.ports.renderable(x);
    this.ports.persist(x);
    if (this.ports.renderable(x)) {
      const hello = await this.launch(x);
      if (hello.id !== x) {
        const failure: Failure = hello.failure ?? (hello.id === null ? { code: 'switch_timeout', detail: `no hello within ${this.helloTimeout} s` }
          : hello.fallback?.requested === x ? { code: hello.fallback.code, ...(hello.fallback.detail !== undefined && { detail: hello.fallback.detail }) }
            : { code: 'wrong_character', detail: `hello character ${hello.id}` });
        this.ports.log(`character switch ${o} -> ${x} failed on the avatar: ${failureText(failure)} hello=${hello.id ?? 'none'}`);
        this.failed(o, x, 'avatar', failure);
        if (switchId !== null) this.ports.log(`character abort ${switchId}: ${text(await this.ports.abort(switchId))}`);
        this.ports.persist(o);
        this.shown = o;
        return this.ports.restartAvatar(o);
      }
    } else if (avatar) {
      this.ports.restartAvatar(x);
    }
    if (switchId !== null) {
      const refused = await this.commit(switchId);
      if (refused !== null) {
        const aborted = await this.ports.abort(switchId);
        this.ports.log(`character abort ${switchId}: ${text(aborted)}`);
        if (aborted.kind !== 'alreadyCommitted') {
          this.failed(o, x, 'commit', refused);
          this.ports.persist(o);
          if (avatar) {
            this.shown = o;
            this.ports.restartAvatar(o);
          }
          return;
        }
      }
      this.agentd = x;
    }
    this.current = x;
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
    this.failure = { target: x, stage, reason: failure.code, ...(failure.detail !== undefined && { detail: failure.detail }) };
    this.ports.record({ component: 'shell', code: 'switch_failed', message: `${o} -> ${x} ${failure.code}`,
      ...(failure.detail !== undefined && { detail: failure.detail }) });
  }

  /** The old `POST /character`; a refusal leaves agentd's character unknown until a later POST, or agentd's report, settles it. */
  private async setAgentd(id: string): Promise<void> {
    const result = await this.ports.setAgentdCharacter(id);
    this.ports.log(`agentd character=${id} ${text(result)}`);
    if (result.kind === 'changed') {
      this.agentd = id;
      return;
    }
    const refusals = (this.reconcile?.refusals ?? 0) + 1;
    this.agentd = null;
    const timer = setTimeout(() => {
      if (this.reconcile?.timer !== timer) return;
      this.reconcile.timer = null;
      this.next();
    }, Math.min(this.agentdRetry * 2 ** (refusals - 1), this.agentdRetryMax) * 1000);
    // The retry runs only while the shell does; it does not keep the process alive.
    timer.unref();
    this.reconcile = { refusals, timer };
  }

  /** Step 5, tried once more with the same switch id; null when committed, else the last refusal. */
  private async commit(switchId: string): Promise<Failure | null> {
    let refused: Failure = { code: '' };
    for (let i = 0; i < 2; i++) {
      const result = await this.ports.commit(switchId);
      if (result.kind === 'committed') return null;
      refused = { code: result.reason, ...('detail' in result && result.detail !== undefined && { detail: result.detail }) };
      this.ports.log(`character commit ${switchId}: ${text(result)}`);
    }
    return refused;
  }

  /** Puts the picture on `o`; restarts the renderer as `o` when that fails too. */
  private async restore(o: string): Promise<void> {
    const reply = await this.show(o);
    if (reply.kind === 'changed') return;
    this.ports.log(`character restore to ${o} failed: ${reply.reason}; restarting the avatar`);
    this.ports.persist(o);
    this.ports.restartAvatar(o);
    this.shown = o;
  }

  /** Sends `set_character` and waits for the link's answer (reply, timeout or a lost connection). */
  private async show(id: string): Promise<Reply> {
    if (!this.ports.setCharacter(id)) return { kind: 'failed', id, reason: 'not_connected' };
    const reply = await new Promise<Reply>((resolve) => { this.waiter = { id, resolve }; });
    if (reply.kind === 'changed') this.shown = id;
    return reply;
  }
}
