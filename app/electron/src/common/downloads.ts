// What the downloads window in the corner of the screen lists: the app's update, the components and the speech models, from the
// first byte until each has ended.
import { DOWNLOAD_ID, type DownloadItem } from '../../../../protocol/ui-bridge/desktop.mts';
import { RUNNING, type StartInstalls } from '../../../../protocol/ui-bridge/components.mts';
import type { UpdateOffer } from '../../../../protocol/ui-bridge/shell.mts';
import type { VoiceHint } from './push-to-talk.ts';
import { isObject, parseJson } from './json.ts';

/** How long one that has come stays listed. */
const DONE_MS = 6000;

type Running = Pick<DownloadItem, 'state' | 'fraction' | 'bytes'> & { version?: string };

export class Downloads {
  /** `closed`: the user put the window away while it ran; it is listed again only if it fails. */
  private readonly items = new Map<string, { item: DownloadItem; closed: boolean }>();
  private readonly changed: (listed: DownloadItem[]) => void;

  constructor(changed: (listed: DownloadItem[]) => void) {
    this.changed = changed;
  }

  /** The components' downloads as runtime.installs has them. */
  installs(list: StartInstalls): void {
    for (const [id, at] of Object.entries(list)) {
      if ('id' in at && RUNNING.has(at.state)) {
        // Installed: only agentd's restart with it is still to come.
        if (this.items.get(id)?.item.state !== 'done' || at.state !== 'installing') this.runs(id, { state: at.state as Running['state'], fraction: at.fraction, bytes: at.bytes });
      } else this.fails(id, at.reason, 'id' in at ? 'job' : 'index');
    }
    for (const [id, { item }] of this.items) if (item.of === 'component' && !(id in list) && RUNNING.has(item.state)) this.drop(id);
  }

  /** These components are in place. */
  installed(ids: string[]): void {
    for (const id of ids) this.ends(id, 'done');
  }

  update(offer: UpdateOffer | null): void {
    const id = DOWNLOAD_ID.app;
    if (offer?.state === 'downloading') this.runs(id, { state: 'downloading', fraction: offer.fraction, bytes: offer.bytes, version: offer.version });
    else if (offer?.state === 'ready') this.ends(id, 'ready');
    // The updater offers it again once its download has failed.
    else if (offer) this.fails(id, 'download', 'job');
    else this.drop(id);
  }

  /** agentd's `voice_download`: a speech model's job, null once it was canceled. */
  voice(data: string): void {
    const e = parseJson(data);
    if (!isObject(e) || (e.id !== DOWNLOAD_ID.breeze && e.id !== DOWNLOAD_ID.base)) return;
    const job = isObject(e.job) ? e.job : null, state = String(job?.state);
    if (state === 'downloading' || state === 'verifying') this.runs(e.id, { state, fraction: Number(job!.fraction), bytes: Number(job!.bytes_total) });
    else if (state === 'done') this.ends(e.id, 'done');
    // The strip beside her tells why the base model did not come, with its keys.
    else if (state === 'failed' && e.id === DOWNLOAD_ID.breeze) this.fails(e.id, String(job!.reason), 'job');
    else this.drop(e.id);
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
