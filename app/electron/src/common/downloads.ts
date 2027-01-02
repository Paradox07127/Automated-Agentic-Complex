// What the downloads window in the corner of the screen lists: the app's update, the components and the speech models, from the
// first byte until each has ended.
import { DOWNLOAD_ID, type DownloadItem } from '../../../../protocol/ui-bridge/desktop.mts';
import { RUNNING, type StartInstalls } from '../../../../protocol/ui-bridge/components.mts';
import type { UpdateOffer } from '../../../../protocol/ui-bridge/shell.mts';
import type { VoiceHint } from './push-to-talk.ts';
import { isObject, parseJson } from './json.ts';

/** How long one that has come stays listed. */
const DONE_MS = 6000;
/** The row of the Breeze engine, whose component has the id of its voice model in agentd's events. */
const BREEZE_ENGINE = 'voice.breeze-engine';

const rowOf = (component: string): string => (component === DOWNLOAD_ID.breeze ? BREEZE_ENGINE : component);
/** The component a row of one is for. */
export const componentOf = (row: string): string => (row === BREEZE_ENGINE ? DOWNLOAD_ID.breeze : row);

type Running = Pick<DownloadItem, 'state' | 'fraction' | 'bytes'> & { version?: string };

export class Downloads {
  /** `closed`: the user put the window away while it ran; it is listed again only if it fails. */
  private readonly items = new Map<string, { item: DownloadItem; closed: boolean }>();
  /** Components in place whose install is still told of: only agentd's restart with them is to come. */
  private readonly placed = new Set<string>();
  /** agentd's last `voice_download` of each model. */
  private readonly heard = new Map<string, object>();
  private readonly changed: (listed: DownloadItem[]) => void;

  constructor(changed: (listed: DownloadItem[]) => void) {
    this.changed = changed;
  }

  /** The components' downloads as runtime.installs has them. */
  installs(list: StartInstalls): void {
    for (const id of this.placed) if (list[id]?.state !== 'installing') this.placed.delete(id);
    for (const [id, at] of Object.entries(list)) {
      if ('id' in at && RUNNING.has(at.state)) {
        if (!this.placed.has(id)) this.runs(rowOf(id), { state: at.state as Running['state'], fraction: at.fraction, bytes: at.bytes });
      } else if (at.state !== 'done') this.fails(rowOf(id), at.reason, 'id' in at ? 'job' : 'index');
    }
    for (const [id, { item }] of this.items) if (item.of === 'component' && !(componentOf(id) in list) && RUNNING.has(item.state)) this.drop(id);
  }

  /** These components are in place. */
  installed(ids: string[]): void {
    for (const id of ids) {
      this.placed.add(id);
      this.ends(rowOf(id), 'done');
    }
  }

  update(offer: UpdateOffer | null): void {
    const id = DOWNLOAD_ID.app;
    if (offer?.state === 'downloading') this.runs(id, { state: 'downloading', fraction: offer.fraction, bytes: offer.bytes, version: offer.version });
    else if (offer?.state === 'ready') this.ends(id, 'ready');
    // The updater offers it again once its download has failed.
    else if (offer && offer.version === this.items.get(id)?.item.version) this.fails(id, 'download', 'job');
    else this.drop(id);
  }

  /** agentd's `voice_download`: a speech model's job, null once it was canceled. */
  voice(data: string): void {
    const e = parseJson(data);
    if (!isObject(e) || (e.id !== DOWNLOAD_ID.breeze && e.id !== DOWNLOAD_ID.base && e.id !== DOWNLOAD_ID.speech)) return;
    this.heard.set(e.id, e);
    this.voiceJob(e.id, e.job);
  }

  /** The speech models agentd downloads now, by its answer to a GET: what began or ended while its feed was away told nothing. */
  async readVoice(get: (path: string) => Promise<{ status: number; body: Record<string, unknown> | null }>): Promise<void> {
    await Promise.all([
      [DOWNLOAD_ID.breeze, '/voice/models'],
      [DOWNLOAD_ID.base, '/voice/base'],
      [DOWNLOAD_ID.speech, '/recognizer/model'],
    ].map(async ([id, path]) => {
      const before = this.heard.get(id!), { status, body } = await get(path!);
      if (status === 200 && this.heard.get(id!) === before) this.voiceJob(id!, id === DOWNLOAD_ID.breeze ? body?.job : body);
    }));
  }

  private voiceJob(id: string, wire: unknown): void {
    const job = isObject(wire) ? wire : null, state = String(job?.state);
    if (state === 'downloading' || state === 'verifying') this.runs(id, { state, fraction: Number(job!.fraction), bytes: Number(job!.bytes_total) });
    else if (state === 'done') this.ends(id, 'done');
    // The strip beside her tells why the base model did not come, with its keys.
    else if (state === 'failed' && id === DOWNLOAD_ID.breeze) this.fails(id, String(job!.reason), 'job');
    else this.drop(id);
  }

  /** The recognition model's, whose end the strip beside her tells. */
  speech(hint: VoiceHint | null): void {
    if (hint?.kind === 'downloading') this.runs(DOWNLOAD_ID.speech, { state: 'downloading', fraction: hint.fraction, bytes: hint.totalMB * 1e6 });
    else this.drop(DOWNLOAD_ID.speech);
  }

  /** agentd stopped: its downloads go on in the next one, which tells of them again. */
  agentdGone(): void {
    this.drop(DOWNLOAD_ID.breeze);
    this.drop(DOWNLOAD_ID.base);
    this.drop(DOWNLOAD_ID.speech);
  }

  /** How many run, with those the user put away. */
  get running(): number {
    return [...this.items.values()].filter((k) => RUNNING.has(k.item.state)).length;
  }

  close(): void {
    for (const [id, kept] of this.items) {
      if (RUNNING.has(kept.item.state)) kept.closed = true;
      else this.items.delete(id);
    }
    this.tell();
  }

  private runs(id: string, { version, ...at }: Running): void {
    const kept = this.items.get(id), again = kept !== undefined && RUNNING.has(kept.item.state);
    const of = id === DOWNLOAD_ID.app ? 'app' : Object.values<string>(DOWNLOAD_ID).includes(id) ? 'voice' : 'component';
    this.items.set(id, { item: { id, of, version: version ?? null, reason: null, why: null, ...at }, closed: again && kept.closed });
    this.tell();
  }

  private ends(id: string, state: 'done' | 'ready'): void {
    const kept = this.items.get(id);
    if (!kept || !RUNNING.has(kept.item.state)) return;
    if (kept.closed) return this.drop(id);
    const item: DownloadItem = { ...kept.item, state, fraction: 1 };
    this.items.set(id, { item, closed: false });
    if (state === 'done') setTimeout(() => { if (this.items.get(id)?.item === item) this.drop(id); }, DONE_MS).unref();
    this.tell();
  }

  /** Only one that was listed: a download the app begins by itself and cannot, as without a network, is told on its own row. */
  private fails(id: string, reason: string | null, why: 'job' | 'index'): void {
    const kept = this.items.get(id);
    if (!kept || !RUNNING.has(kept.item.state)) return;
    this.items.set(id, { item: { ...kept.item, state: 'failed', reason, why }, closed: false });
    this.tell();
  }

  private drop(id: string): void {
    if (this.items.delete(id)) this.tell();
  }

  private tell(): void {
    this.changed([...this.items.values()].filter((k) => !k.closed).map((k) => k.item));
  }
}
