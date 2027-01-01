import type { TFunction } from 'i18next';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type HTMLAttributes, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_MESSAGE, type Emote } from '../../../../protocol/ui-bridge/desktop.mts';
import { IMAGE_FILE_TYPES, MAX_IMAGE_BYTES, MAX_SCOPE_FILES } from '../../../../protocol/ui-bridge/shell.mts';
import { getBridge, type DesktopState, type PickedHandle } from '../../bridge';
import type { DroppedHandle } from '../../bridge/adopt';
import { post } from '../../bridge/agentd';
import type { RuntimeInfo } from '../../domain';
import { bridgeFailure, codeText } from '../../domain/errorText';
import { FixActions, OPS } from '../../features/fix';
import { navigate } from '../../shell/nav';
import { append, typeInto, useDictation, type MicState } from '../../shell/dictation';
import { keepsPage } from '../../shell/pageInUse';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { usePilots } from '../../data/pilots';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { Btn, Icon, IconBtn, Menu, TextArea, type MenuItem } from '../../ui';
import { PowerState } from '../../ui/game';
import { AttachTray, type TrayItem } from './AttachTray';
import { EmoteBoard } from './Emotes';
import { reasonOf } from './reasons';
import { inputChanged, releaseScope, watchInput } from './useSendState';
import styles from './Composer.module.css';

/** Per-message options agentd takes beside the text (control_panel.py messages). */
export interface SendOptions {
  /** Attach the front window. */
  look: boolean;
  /** The 资料 scope this turn may read. */
  scope_id?: string;
  /** Picker handles not yet made into a scope; the page makes it once the user has agreed to the send. */
  files?: PickedHandle[];
  /** The turn of this conversation the line answers; agentd routes it to the full kernel. */
  quote_turn?: { turn_id: string; part: 'user' | 'reply' };
  /** The id of the emote the text is the meaning of. */
  emote?: string;
}

/** A line the user quotes: its text for the banner, its turn and which half of it for agentd. */
export interface Quote {
  text: string;
  turn_id: string;
  part: 'user' | 'reply';
}

/** What `onSend` settled: `sent` the line left the input (agentd took it, or the failure card holds it now); `kept` nothing left it; `spent` the file handles were tried and are gone, the text stays.
 * `{ message: 'kept', scope_id }`: the line stayed, but its files were already made into that scope, which the next send takes in their place. */
export type SendResult = 'sent' | 'kept' | 'spent' | { message: 'kept'; scope_id: string };

/** What the strips above already offer: 无可用模型 has 前往配置 and 重新检测, the not-ready kernel line links 设置 › 内核. */
const NO_MODEL_OFFERS = ['open_kernel', 'retest_model'] as const;
const KERNEL_LINE_OFFERS = ['open_kernel'] as const;

export interface ComposerDraft {
  text: string;
  topic: string;
  add?: true;
}

export interface ComposerProps {
  /** The program that answers in this topic, null for her. */
  pilot?: string | null;
  /** Why no program can be let in or sent off from here: the topic's character is not the one on the desktop. */
  elsewhere?: string | null;
  /** Stable error code from the latest turn or send refusal. */
  modelError?: string | null;
  /** Pi lacks the key of its saved `provider`; `other` is a signed-in engine it could go back to. */
  piKey?: { provider: string; other: string | null } | null;
  /** Archived conversations cannot send; they offer 「恢复话题」. */
  history: boolean;
  /** agentd is busy and this topic is not her active one: agentd cannot make it active until she is done. */
  busy: boolean;
  /** Selected kernel when it is not ready (banner only: agentd picks the quick reply or the full kernel itself). */
  kernel: RuntimeInfo | null;
  /** Why that kernel is not ready, as agentd's runtime error code. */
  kernelError?: string | null;
  /** Text of a message that failed to send; kept for 「重新发送」. */
  failed: { text: string; reason: string; code?: string } | null;
  sending: boolean;
  /** Whether her engine opens files (opensFiles). */
  canAttach: boolean;
  /** The emotes 战术表情 offers; without any it is not there. */
  emotes?: readonly Emote[];
  /** Why 看一眼屏幕 is off (screenshot sharing is off), else null. */
  lookOff?: string | null;
  /** One line from the last send's receipt (scope warning). */
  notice?: string | null;
  onSend: (text: string, options: SendOptions) => Promise<SendResult>;
  onResend: () => void;
  onDiscardFailed: () => void;
  onRestore?: () => void;
  onRecheck: () => void;
  /** 停止, while she answers, works or speaks; null hides it. */
  onStop: (() => void) | null;
  /** Text for the input of `topic`; used once, then `onDraftUsed`. `add`: it goes under what is typed, and the input takes the focus. */
  draft?: ComposerDraft | null;
  onDraftUsed?: () => void;
  /** Files dropped on the dialog for `topic`; used once, then `onDroppedUsed`. */
  dropped?: { files: File[]; topic: string | null } | null;
  onDroppedUsed?: () => void;
  /** The topic the input writes to; each keeps its own draft. */
  topicId: string;
  quote?: Quote | null;
  onClearQuote?: () => void;
}

/** What is typed and attached for one topic. `files` are picker handles, good only in the page that picked them. */
interface Draft {
  /** A new edit can contain the same words as the one on its way. */
  input: { text: string };
  files: PickedHandle[];
  look: boolean;
  /** The scope the files of a kept line were made into, with their names; their handles are spent. */
  scope?: { id: string; names: string[] };
}

const EMPTY: Draft = { input: { text: '' }, files: [], look: false };

/** Unsent drafts by topic id, for the life of the page. */
const drafts = new Map<string, Draft>();
keepsPage(() => drafts.size > 0);
const pending = new Set<{ topic: string; sending: boolean }>();
function begin(topic: string, sending = false) {
  const job = { topic, sending };
  pending.add(job);
  if (sending) inputChanged();
  return job;
}
/** Keys whose draft went on to another key: a character's no-topic-yet key to the topic her first line opened. */
const moved = new Map<string, string>();
const at = (k: string) => moved.get(k) ?? k;
const kept = (k: string) => drafts.get(at(k)) ?? EMPTY;
/** A line typed under `k` is on its way. */
const leaves = (k: string) => [...pending].some((job) => job.sending && at(job.topic) === at(k));
function update(k: string, change: (cur: Draft) => Draft) {
  const d = change(kept(k));
  if (d.input.text === '' && d.files.length === 0 && !d.look && !d.scope) drafts.delete(at(k));
  else drafts.set(at(k), d);
  inputChanged();
}

/** A deleted topic's draft goes, and the files picked for it are let go. */
export function dropDraft(topic: string) {
  for (const job of pending) if (at(job.topic) === topic) pending.delete(job);
  for (const [from, to] of moved) if (to === topic) moved.delete(from);
  const d = drafts.get(topic);
  for (const f of d?.files ?? []) void getBridge().files.release?.(f.handle);
  if (d?.scope) releaseScope(d.scope.id);
  drafts.delete(topic);
  inputChanged();
}

/** The draft kept under `from` is `to`'s from now on, with what is typed under `from` or settled by a send from it later. */
export function moveDraft(from: string, to: string) {
  const d = drafts.get(from);
  if (d && !drafts.has(to)) drafts.set(to, d);
  drafts.delete(from);
  moved.set(from, to);
  inputChanged();
}

const NO_MODEL = new Set(['no_llm', 'missing_api_key', 'native_login_required', 'local_runtime_missing', 'credentials_rejected',
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable', 'pi_connection_missing']);

const IMAGE = new RegExp(`\\.(${IMAGE_FILE_TYPES.join('|')})$`, 'i');

/** Least time between two warm-ups. */
const PREWARM_COOLDOWN_MS = 30_000;

/** The draft's files other than those the line took. */
const unsent = (cur: Draft, sent: Draft) => cur.files.filter((f) => !sent.files.some((s) => s.handle === f.handle));
/** The draft after its line went: the text only if it was not edited since, not the files or scope the line took, and 看一眼屏幕 if set since. */
const without = (cur: Draft, sent: Draft): Draft => ({
  input: cur.input === sent.input ? EMPTY.input : cur.input,
  files: unsent(cur, sent),
  look: cur.look && !sent.look,
  ...(cur.scope && cur.scope !== sent.scope ? { scope: cur.scope } : {}),
});

/** 语音输入's failure, with a fix. */
function micFailed(e: unknown, noMic: boolean, t: TFunction<['chat', 'features']>) {
  const { code, detail } = bridgeFailure(e);
  // Without an input nothing records, whatever the shell found missing first (it asks for the model before the microphone).
  if (noMic) {
    toast(t('chat:actions.voiceNoMic'), {
      severity: 'warning',
      action: { label: t('chat:actions.chooseMic'), onClick: () => navigate({ page: 'features', item: 'micDevice' }) },
    });
  } else if (code === 'declined' && detail) toast(detail, { severity: 'danger' });
  else {
    toast(t('chat:actions.voiceFailed'), {
      severity: 'danger',
      action: { label: t('features:fix.actions.copy_diagnostics'), onClick: () => void OPS['app.action copy_diagnostics']!().then(({ message, ...opts }) => toast(message, opts)) },
    });
  }
}

/** 语音输入. Off, it says why; with the voice plug-in off a click opens its card, without the microphone its permission row. */
function MicKey({ state, keys }: { state: MicState; keys: HTMLAttributes<HTMLElement> }) {
  const { t } = useTranslation(['surfaces', 'shell']);
  const on = usePlugins().voice;
  const [voice, setVoice] = useState<DesktopState['pips']['voice'] | null>(null);
  useEffect(() => {
    if (on) return getBridge().desktop.onState((s) => setVoice(s.pips.voice));
  }, [on]);
  const off = !on ? offReason('voice') : voice === 'denied' ? t('dock.micDenied') : voice !== 'on' ? t('dock.voiceOff') : null;
  const openOff = () => {
    if (!on) navigate(switchRoute('voice'));
    else if (voice === 'denied') navigate({ page: 'settings', group: 'privacy', item: 'microphone' });
  };
  return (
    <span className={styles.round} data-mic="" {...(off ? { onClick: openOff } : keys)}>
      <IconBtn icon="mic" label={state ? t(state === 'held' ? 'dock.talkHoldDraft' : 'dock.talkTapDraft') : t('shared.voiceInput')} pressed={state != null}
        disabled={off != null} disabledReason={off ?? undefined} />
    </span>
  );
}

/** Who answers in a program's topic: 收回 while it drives her, else what brings it back. */
function PilotStrip({ name, elsewhere }: { name: string; elsewhere: string | null }) {
  const { t } = useTranslation(['chat', 'settingsGroups', 'surfaces', 'ui']);
  const { pilots, hidden, error, back, drive } = usePilots();
  const unread = usePlugins().external_access && !pilots && error;
  const driving = elsewhere === null && pilots?.driving === name;
  const bot = pilots?.bots.find((b) => b.name === name);
  const off = elsewhere ?? (hidden ? t('settingsGroups:pilots.why.hidden') : undefined);
  const refused = !driving && drive.data?.reason;
  const failed = !driving && drive.error ? reasonOf(drive.error) : back.error && reasonOf(back.error);
  return (
    <div className={styles.kernel} role="status">
      <b>{unread ? t('ui:readFailed', { reason: reasonOf(unread) }) : t(driving ? 'pilot.driving' : 'pilot.away', { name })}</b>
      {(refused || failed) && <span className={styles.cap}>{failed || t(`settingsGroups:pilots.why.${refused as Exclude<typeof refused, false | undefined>}`)}</span>}
      <span className={styles.sp} />
      {driving ? <Btn size="sm" loading={back.isPending} onClick={() => back.mutate()}>{t('surfaces:chip.takeBack')}</Btn>
        : bot && <Btn size="sm" loading={drive.isPending} disabled={off !== undefined} disabledReason={off} onClick={() => drive.mutate(bot.id)}>{t('settingsGroups:pilots.drive')}</Btn>}
    </div>
  );
}

/** Input area: kernel / model notices, send failure with the original text kept, quote, tray, then the input, 停止, 按住说话 and ＋; Enter sends. */
export function Composer(p: ComposerProps) {
  const pilot = p.pilot ?? null;
  const { t, i18n } = useTranslation(['chat', 'common', 'plugins', 'features']);
  const noAttach = pilot !== null ? t('pilot.textOnly', { name: pilot }) : t('composer.noAttach', { reason: offReason('personal_agent') });
  const key = p.topicId;
  const d = useSyncExternalStore(watchInput, () => kept(key));
  const leaving = useSyncExternalStore(watchInput, () => leaves(key));
  const { text } = d.input;
  const [note, setNote] = useState<{ topic: string; text: string } | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const plusKey = useRef<HTMLSpanElement>(null);
  const { canAttach } = p;
  const noModel = NO_MODEL.has(p.modelError ?? p.kernel?.reason ?? '');
  const now = useRef(key);
  now.current = key;
  const quoteNow = useRef(p.quote);
  quoteNow.current = p.quote;
  const field = useRef<HTMLTextAreaElement>(null);
  // A kept draft mounts with the cursor before it.
  const mounted = useCallback((el: HTMLTextAreaElement | null) => {
    field.current = el;
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const warmedAt = useRef(-Infinity);
  const shown = useRuntimeSnapshot()?.visibility.hidden === false;
  const onScreen = (k: string) => field.current != null && at(k) === at(now.current);
  const tell = (k: string, text: string | null) => onScreen(k) && setNote(text === null ? null : { topic: k, text });
  const mic = useDictation((words) => {
    if (field.current && onScreen(key)) typeInto(field.current, words);
    else update(key, (cur) => ({ ...cur, input: { text: append(cur.input.text, words) } }));
  }, (e, noMic) => micFailed(e, noMic, t));
  const edit = (next: Partial<Draft>) => update(key, (cur) => ({ ...cur, ...next }));
  // Her engine ends while nobody talks to her: opening the page, coming back to it and typing start it before the first line; only typing does while she is hidden. A program that answers has its own.
  const warm = () => {
    if (pilot !== null || Date.now() - warmedAt.current < PREWARM_COOLDOWN_MS) return;
    warmedAt.current = Date.now();
    // A failed warm-up changes nothing: the send that follows reports the same error.
    void post('/chat/prewarm', {}).catch(() => {});
  };
  useEffect(() => {
    if (p.history || !shown) return;
    warm();
    window.addEventListener('focus', warm);
    return () => window.removeEventListener('focus', warm);
  }, [p.history, pilot, shown]);
  useEffect(() => {
    if (!p.draft || p.draft.topic !== key) return;
    // An example never replaces what the user typed.
    if (text.trim() === '') edit({ input: { text: p.draft.text } });
    else if (p.draft.add && p.draft.text !== '') edit({ input: { text: `${text}\n${p.draft.text}` } });
    if (p.draft.add) field.current?.focus();
    p.onDraftUsed?.();
  }, [p.draft]);
  useEffect(() => {
    // `adopt` is declared below the history view's early return, which never takes a drop.
    if (!p.dropped || p.history || p.dropped.topic !== key) return;
    void adopt(p.dropped.files, false);
    p.onDroppedUsed?.();
  }, [p.dropped]);
  const stop = p.onStop && (
    <span className={styles.round}>
      <IconBtn icon="stop" label={t('common:actions.stop')} onClick={p.onStop} />
    </span>
  );
  if (p.history) {
    return (
      <div className={styles.root}>
        <div className={styles.hist}>
          <span>{t('composer.archived')}</span>
          <span className={styles.sp} />
          {stop}
          <Btn size="sm" variant="secondary" onClick={p.onRestore}>
            {t('composer.restore')}
          </Btn>
        </div>
      </div>
    );
  }
  const look = d.look && !p.lookOff;
  const said = text.trim();
  const waits = () => p.sending || p.busy || leaves(key);
  const send = async () => {
    // The words still to come go with this line: Enter ends the take, and again sends them.
    if (mic.live.current) return mic.end();
    if (said === '' || waits()) return;
    if ([...said].length > MAX_MESSAGE) return void tell(key, t('composer.tooLong', { max: MAX_MESSAGE }));
    // A kept scope goes in place of files; files picked since wait in the tray for the next line. Where her engine opens no files
    // agentd takes neither, so the line goes without them and they wait too.
    const withheld = !canAttach && (d.files.length > 0 || d.scope != null);
    const from: Draft = !canAttach ? { input: d.input, files: [], look: d.look } : d.scope ? { ...d, files: [] } : d;
    const waiting = canAttach && d.scope ? d.files.length : 0;
    const quoted = p.quote;
    const job = begin(key, true);
    try {
      const result = await p.onSend(said, {
        look,
        ...(from.scope ? { scope_id: from.scope.id } : from.files.length > 0 ? { files: from.files } : {}),
        ...(quoted ? { quote_turn: { turn_id: quoted.turn_id, part: quoted.part } } : {}),
      });
      if (!pending.has(job)) return typeof result === 'object' && !from.scope ? releaseScope(result.scope_id) : undefined;
      if (result === 'kept') return;
      if (typeof result === 'object') return update(key, (cur) => ({ ...cur, scope: from.scope ?? { id: result.scope_id, names: from.files.map((f) => f.displayName) }, files: unsent(cur, from) }));
      update(key, (cur) => (result === 'sent' ? without(cur, from) : { ...cur, files: unsent(cur, from) }));
      if (result === 'sent' && onScreen(key)) {
        tell(key, withheld ? noAttach : waiting > 0 ? t('composer.filesWait', { count: waiting }) : null);
        if (quoted && quoteNow.current === quoted) p.onClearQuote?.();
      }
    } finally {
      pending.delete(job);
      inputChanged();
    }
  };
  const take = (pick: ReturnType<typeof begin>, got: PickedHandle[], left: number, reason: string | null) => {
    if (!pending.delete(pick)) {
      for (const f of got) void getBridge().files.release?.(f.handle);
      return;
    }
    const k = pick.topic;
    update(k, (cur) => {
      const all = [...cur.files, ...got];
      const over = all.slice(MAX_SCOPE_FILES);
      for (const f of over) void getBridge().files.release?.(f.handle);
      const count = left + over.length;
      const why = reason ?? (over.length > 0 ? t('composer.maxFilesShort', { max: MAX_SCOPE_FILES }) : null);
      tell(k, count > 0 ? (why ? t('composer.notAttachedWhy', { count, reason: why }) : t('composer.notAttached', { count })) : null);
      return { ...cur, files: all.slice(0, MAX_SCOPE_FILES) };
    });
  };
  const addFile = async () => {
    const pick = begin(key);
    try {
      const h = await getBridge().files.pickFile({ purpose: 'scope_file' });
      if (h) take(pick, [h], 0, null);
    } catch (e) {
      tell(key, t('composer.attachFailed', { reason: reasonOf(e) }));
    } finally {
      pending.delete(pick);
    }
  };
  /** Pasted images go as bytes (they have no path), every other file through the shell's drop handles. */
  const adopt = async (files: File[], pasted: boolean) => {
    if (!canAttach) return void tell(key, noAttach);
    const pick = begin(key);
    const f = getBridge().files;
    const room = MAX_SCOPE_FILES - kept(key).files.length;
    const images = pasted ? files.filter((x) => IMAGE_FILE_TYPES.some((ext) => x.type === `image/${ext}`)) : [];
    const fit = images.filter((x) => x.size <= MAX_IMAGE_BYTES).slice(0, room);
    const rest = room > 0 ? files.filter((x) => !images.includes(x)) : [];
    const got: DroppedHandle[] = [];
    let why: string | null = null;
    const reads = await Promise.allSettled([
      (async () => (fit.length > 0 && (await f.adoptPasted?.(await Promise.all(fit.map(async (x) => ({ type: x.type, data: await x.arrayBuffer() })))))) || [])(),
      (async () => (rest.length > 0 && (await f.adoptDropped?.(rest))) || [])(),
    ]);
    for (const r of reads) {
      if (r.status === 'fulfilled') got.push(...r.value);
      else why ??= reasonOf(r.reason);
    }
    const left = files.length - got.length;
    const reason = why ?? (got.length >= room ? t('composer.maxFilesShort', { max: MAX_SCOPE_FILES }) : images.length > fit.length ? t('composer.imageTooBig', { max: MAX_IMAGE_BYTES / 1024 / 1024 }) : null);
    take(pick, got, left, left > 0 ? reason : null);
  };
  const plus: MenuItem[] = [
    { kind: 'item', label: t('composer.addFile'), disabled: !canAttach || d.files.length >= MAX_SCOPE_FILES, reason: canAttach ? t('composer.maxFiles', { max: MAX_SCOPE_FILES }) : noAttach, onSelect: () => void addFile() },
    { kind: 'item', label: t('composer.attachLook'), checked: look, disabled: p.lookOff != null, reason: p.lookOff ?? undefined, onSelect: () => edit({ look: !d.look }) },
    ...(p.emotes?.length ? [{ kind: 'item' as const, label: t('composer.emotes'), disabled: p.sending || p.busy || leaving, reason: t('composer.waitOperator'), onSelect: () => setPicking(key) }] : []),
  ];
  const scopeNames = d.scope ? new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(d.scope.names) : '';
  const tray: TrayItem[] = [
    ...(d.scope
      ? [{
          key: `scope:${d.scope.id}`,
          name: scopeNames,
          icon: 'file' as const,
          removeLabel: t('composer.removeFile', { name: scopeNames }),
          onRemove: () => {
            const id = d.scope!.id;
            update(key, ({ scope: _, ...cur }) => cur);
            releaseScope(id);
          },
        }]
      : []),
    ...d.files.map((f) => ({
      key: f.handle,
      name: f.displayName,
      icon: IMAGE.test(f.displayName) ? ('g-image' as const) : ('file' as const),
      removeLabel: t('composer.removeFile', { name: f.displayName }),
      onRemove: () => {
        update(key, (cur) => ({ ...cur, files: cur.files.filter((x) => x.handle !== f.handle) }));
        void getBridge().files.release?.(f.handle);
      },
    })),
    ...(look ? [{ key: 'look', name: t('plugins:screen_reading'), icon: 'g-window' as const, flag: true, removeLabel: t('composer.removeLook'), onRemove: () => edit({ look: false }) }] : []),
  ];
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const body = (
    <div className={styles.root}>
      {pilot !== null && <PilotStrip key={pilot} name={pilot} elsewhere={p.elsewhere ?? null} />}
      {p.kernel && !noModel && (
        <div className={styles.kernel} role="alert">
          <span className={styles.flagMark} aria-hidden="true">
            ▲
          </span>
          <b>{t('composer.kernelNotReady')}</b>
          <span className={styles.cap}>{t('composer.kernelNameNotReady', { name: p.kernel.name })}</span>
          {codeText(p.kernelError) && <span className={styles.cap}>{codeText(p.kernelError)}</span>}
          <a href="#/settings?group=kernel">{t('composer.kernelLink')}</a>
          <span className={styles.sp} />
          <Btn size="sm" variant="ghost" icon="refresh" onClick={p.onRecheck}>
            {t('composer.recheck')}
          </Btn>
        </div>
      )}
      {p.failed && (
        <div className={styles.failed} role="alert">
          <span className={styles.failedText}>{p.failed.text}</span>
          <span className={styles.err}>{t('composer.sendFailed', { reason: p.failed.reason })}</span>
          <Btn size="sm" variant="secondary" icon="refresh" tail="refresh" loading={p.sending} onClick={p.onResend}>
            {t('composer.resend')}
          </Btn>
          <Btn size="sm" variant="text" onClick={p.onDiscardFailed}>
            {t('composer.discard')}
          </Btn>
          {p.failed.code && <FixActions code={p.failed.code} omit={noModel ? NO_MODEL_OFFERS : p.kernel ? KERNEL_LINE_OFFERS : undefined} />}
        </div>
      )}
      {p.notice && <p className={styles.notice}>{p.notice}</p>}
      {note && at(note.topic) === at(key) && <p className={styles.notice}>{note.text}</p>}
      {p.quote && (
        <div className={styles.quote}>
          <Icon name="g-quote" size={14} />
          <span className={styles.quoteText}>{p.quote.text}</span>
          <IconBtn icon="close" size="sm" label={t('composer.cancelQuote')} onClick={p.onClearQuote} />
        </div>
      )}
      <AttachTray items={tray} />
      <div className={styles.cbar}>
        <TextArea
          ref={mounted}
          label={t('composer.message')}
          look="capsule"
          autoGrow
          value={text}
          placeholder={p.busy ? t('composer.waitOperator') : t('composer.placeholder')}
          onChange={(text) => {
            edit({ input: { text } });
            if (text !== '') warm();
          }}
          onKeyDown={onKey}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length === 0) return;
            // A clipboard with text too keeps its text paste.
            if (e.clipboardData.getData('text/plain') === '') e.preventDefault();
            void adopt(files, true);
          }}
        />
        {stop}
        <MicKey state={mic.state} keys={mic.keys} />
        <span ref={plusKey} className={styles.round}>
          <Menu label={t('composer.attach')} icon="plus" align="right" items={plus} />
        </span>
        {picking === key && <EmoteBoard emotes={p.emotes!} root={plusKey} onClose={() => setPicking(null)} onPick={(emote, name) => void (waits() ? tell(key, t('composer.waitOperator')) : p.onSend(name, { look: false, emote: emote.id }))} />}
      </div>
    </div>
  );
  // No model: the input stays usable under the strip, since agentd may still route the line once an account is signed in.
  return noModel ? (
    <PowerState
      state="unlinked"
      mode="block"
      guide="chat-model"
      title={t('composer.noModel')}
      reason={!p.piKey ? t('composer.noModelReason')
        : p.piKey.other ? t('composer.noModelPiKeyOr', { provider: p.piKey.provider, name: p.piKey.other })
        : t('composer.noModelPiKey', { provider: p.piKey.provider })}
      action={{ label: t('composer.setUp'), onClick: () => navigate({ page: 'settings', group: 'kernel', item: p.piKey ? 'apikey' : 'svc' }) }}
      more={
        <Btn size="sm" variant="ghost" icon="refresh" onClick={p.onRecheck}>
          {t('composer.recheck')}
        </Btn>
      }>
      {body}
    </PowerState>
  ) : (
    body
  );
}
