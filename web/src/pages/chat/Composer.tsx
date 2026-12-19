import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState, type PickedHandle } from '../../bridge';
import type { DroppedHandle } from '../../bridge/adopt';
import { post } from '../../bridge/agentd';
import type { RuntimeInfo } from '../../domain';
import { FixActions } from '../../features/fix';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Icon, IconBtn, Menu, TextArea, type MenuItem } from '../../ui';
import { PowerState } from '../../ui/game';
import { AttachTray, type TrayItem } from './AttachTray';
import { reasonOf } from './reasons';
import styles from './Composer.module.css';

/** Per-message options agentd takes beside the text (control_panel.py messages). */
export interface SendOptions {
  /** Attach the front window. */
  look: boolean;
  /** Keep this turn out of the history and memory. */
  no_memory: boolean;
  /** The 资料 scope this turn may read; never with no_memory. */
  scope_id?: string;
  /** Picker handles not yet made into a scope; the page makes it once the user has agreed to the send. */
  files?: PickedHandle[];
  /** The turn of this conversation the line answers; agentd routes it to the full kernel. */
  quote_turn?: { turn_id: string; part: 'user' | 'reply' };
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

export interface ComposerProps {
  roleName: string;
  /** Stable error code from the latest turn or send refusal. */
  modelError?: string | null;
  /** Archived conversations cannot send; they offer 「恢复对话」. */
  history: boolean;
  /** agentd is busy and this topic is not her active one: agentd cannot make it active until she is done. */
  busy: boolean;
  /** The foreground run works: a new line is answered by the read-only side session; the box's placeholder says so. */
  sideHint?: boolean;
  /** The task column shows its decision, the screen's one yellow button: 发送 steps down to secondary. */
  quietSend?: boolean;
  /** Selected kernel when it is not ready (banner only: agentd picks the quick reply or the full kernel itself). */
  kernel: RuntimeInfo | null;
  /** Text of a message that failed to send; kept for 「重新发送」. */
  failed: { text: string; reason: string; code?: string; options?: SendOptions } | null;
  sending: boolean;
  /** Why 看一眼屏幕 is off (screenshot sharing is off), else null. */
  lookOff?: string | null;
  /** One line from the last send's receipt (scope warning, read-only turn). */
  notice?: string | null;
  onSend: (text: string, options: SendOptions) => Promise<SendResult>;
  onResend: () => void;
  onDiscardFailed: () => void;
  onRestore?: () => void;
  onRecheck: () => void;
  /** Text for the input of `topic`; used once, then `onDraftUsed`. */
  draft?: { text: string; topic: string | null } | null;
  onDraftUsed?: () => void;
  /** Files dropped on the dialog for `topic`; used once, then `onDroppedUsed`. */
  dropped?: { files: File[]; topic: string | null } | null;
  onDroppedUsed?: () => void;
  /** The topic the input writes to; each keeps its own draft. Null: one draft for all. */
  topicId?: string | null;
  quote?: Quote | null;
  onClearQuote?: () => void;
}

/** What is typed and attached for one topic. `files` are picker handles, good only in the page that picked them. */
interface Draft {
  text: string;
  files: PickedHandle[];
  look: boolean;
  noMem: boolean;
  /** The scope the files of a kept line were made into; their handles are spent. */
  scope?: string;
}

const EMPTY: Draft = { text: '', files: [], look: false, noMem: false };

/** Unsent drafts by topic id, for the life of the page. */
const drafts = new Map<string, Draft>();
/** Keys whose draft went on to another key: a character's no-topic-yet key to the topic her first line opened. */
const moved = new Map<string, string>();
const at = (k: string | null) => (k == null ? null : (moved.get(k) ?? k));

/** The draft kept under `from` is `to`'s from now on, with what is typed under `from` or settled by a send from it later. */
export function moveDraft(from: string, to: string) {
  const d = drafts.get(from);
  if (d && !drafts.has(to)) drafts.set(to, d);
  drafts.delete(from);
  moved.set(from, to);
}

const NO_MODEL = new Set(['no_llm', 'missing_api_key', 'native_login_required', 'local_runtime_missing', 'credentials_rejected',
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable', 'pi_connection_missing']);

/** The image types among the picker's scope_file types (app/electron SCOPE_FILE_TYPES). */
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** A typing pause this long warms the quick session before 发送. */
const PREWARM_PAUSE_MS = 600;

/** What one line may carry: agentd's text limit (invalid_text), its scope's file count and its image size. */
export const MAX_TEXT = 8000;
const MAX_FILES = 16;
const MAX_IMAGE = 5 * 1024 * 1024;

/** The draft after its line went: the text only if it was not edited since, and not the files the line took. */
const without = (cur: Draft, sent: Draft): Draft => ({ ...EMPTY, text: cur.text === sent.text ? '' : cur.text, files: cur.files.filter((f) => !sent.files.some((s) => s.handle === f.handle)) });

/** 语音输入: held down, the push-to-talk key's press and release (desktop.action `talk`, as her hover buttons' 说话), with the
 *  pointer or Space. Off, it says why; with the voice plug-in off a click opens its card, without the microphone its permission row.
 *  The spoken line does not carry 此轮不记录, so the key is off while it is on. */
function MicKey({ noMem }: { noMem: boolean }) {
  const { t } = useTranslation(['surfaces', 'shell', 'chat']);
  const on = usePlugins().voice;
  const [voice, setVoice] = useState<DesktopState['pips']['voice'] | null>(null);
  useEffect(() => getBridge().desktop.onState((s) => setVoice(s.pips.voice)), []);
  const [held, setHeld] = useState(false);
  const holding = useRef(false);
  const talk = (phase: 'start' | 'stop') => {
    if (holding.current === (phase === 'start')) return;
    holding.current = phase === 'start';
    setHeld(holding.current);
    void getBridge().desktop.action('talk', phase).catch(() => {
      holding.current = false;
      setHeld(false);
      if (phase === 'start') toast(t('chat:actions.voiceFailed'), { severity: 'warning' });
    });
  };
  const stop = () => talk('stop');
  useEffect(() => {
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('blur', stop);
      stop();
    };
  }, []);
  useEffect(() => {
    if (noMem) stop();
  }, [noMem]);
  useEffect(() => {
    if (!held) return;
    // Space may be let go after focus left the key.
    const up = (e: globalThis.KeyboardEvent) => e.key === ' ' && stop();
    window.addEventListener('keyup', up);
    return () => window.removeEventListener('keyup', up);
  }, [held]);
  const off = noMem ? t('chat:composer.noMemMic') : !on ? offReason('voice') : voice === 'denied' ? t('dock.micDenied') : voice !== 'on' ? t('dock.voiceOff') : null;
  const openOff = () => {
    if (!on) navigate(switchRoute('voice'));
    else if (voice === 'denied') navigate({ page: 'settings', group: 'privacy', item: 'microphone' });
  };
  return (
    <span
      className={styles.round}
      data-mic=""
      onClick={off && !noMem ? openOff : undefined}
      onPointerDown={(e) => {
        if (off || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        talk('start');
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onBlur={stop}
      onKeyDown={(e) => {
        if (off || e.key !== ' ') return;
        e.preventDefault();
        if (!e.repeat) talk('start');
      }}
      onKeyUp={(e) => {
        if (e.key !== ' ') return;
        e.preventDefault();
        stop();
      }}>
      <IconBtn icon="mic" label={held ? t('dock.talkHold') : t('shared.voiceInput')} pressed={held} disabled={off != null} {...(off ? { disabledReason: off } : {})} />
    </span>
  );
}

/** Input area: kernel / model notices, send failure with the original text kept, quote, tray, then ＋, the input and 发送. */
export function Composer(p: ComposerProps) {
  const { t } = useTranslation(['chat', 'common', 'plugins']);
  const noAttach = t('composer.noAttach', { reason: offReason('personal_agent') });
  const noMemFiles = t('composer.noMemFiles');
  const key = p.topicId ?? null;
  const kept = (k: string | null) => {
    const a = at(k);
    return (a != null && drafts.get(a)) || EMPTY;
  };
  const [shown, setShown] = useState(key);
  const [d, setD] = useState<Draft>(() => kept(key));
  if (shown !== key) {
    setShown(key);
    setD(kept(key));
  }
  const [note, setNote] = useState<string | null>(null);
  const canAttach = usePlugins().personal_agent;
  const noModel = NO_MODEL.has(p.modelError ?? p.kernel?.reason ?? '');
  // The topic and draft on screen now, for work that finishes later.
  const now = useRef({ key, d });
  now.current = { key, d: shown === key ? d : kept(key) };
  /** Topics whose send is in flight. */
  const inflight = useRef(new Set<string | null>());
  const [turnSeq, setTurnSeq] = useState(0);
  const prewarmed = useRef(new Set<string>());
  const warmKey = `${key ?? ''}:${turnSeq}`;
  /** Changes the draft of topic `k`, on screen or not; with the composer gone it stays in `drafts`. */
  const onScreen = (k: string | null) => at(k) === at(now.current.key);
  const update = (k: string | null, change: (cur: Draft) => Draft) => {
    const next = change(onScreen(k) ? now.current.d : kept(k));
    const a = at(k);
    if (a != null) drafts.set(a, next);
    if (onScreen(k)) {
      now.current.d = next;
      setD(next);
    }
  };
  const tell = (k: string | null, text: string | null) => onScreen(k) && setNote(text);
  const edit = (next: Partial<Draft>) => update(key, (cur) => ({ ...cur, ...next }));
  useEffect(() => {
    const a = at(key);
    if (a != null) drafts.set(a, d);
  }, [key, d]);
  useEffect(() => {
    if (p.history || d.text.trim() === '' || prewarmed.current.has(warmKey)) return;
    // A failed warm-up changes nothing: the send that follows reports the same error.
    const t = setTimeout(() => {
      prewarmed.current.add(warmKey);
      void post('/chat/prewarm', {}).catch(() => prewarmed.current.delete(warmKey));
    }, PREWARM_PAUSE_MS);
    return () => clearTimeout(t);
  }, [p.history, d.text, warmKey]);
  useEffect(() => {
    if (!p.draft || p.draft.topic !== key) return;
    // An example never replaces what the user typed.
    if (d.text.trim() === '') edit({ text: p.draft.text });
    p.onDraftUsed?.();
  }, [p.draft]);
  useEffect(() => {
    // `adopt` is declared below the history view's early return, which never takes a drop.
    if (!p.dropped || p.history || p.dropped.topic !== key) return;
    void adopt(p.dropped.files, false);
    p.onDroppedUsed?.();
  }, [p.dropped]);
  if (p.history) {
    return (
      <div className={styles.root}>
        <div className={styles.hist}>
          <span>{t('composer.archived')}</span>
          <span className={styles.sp} />
          <Btn size="sm" variant="secondary" onClick={p.onRestore}>
            {t('composer.restore')}
          </Btn>
        </div>
      </div>
    );
  }
  const look = d.look && !p.lookOff;
  const said = d.text.trim();
  const send = async () => {
    if (said === '' || p.sending || p.busy || inflight.current.has(key)) return;
    if ([...said].length > MAX_TEXT) return setNote(t('composer.tooLong', { max: MAX_TEXT }));
    // A kept scope goes in place of files; files picked since wait in the tray for the next line.
    const from = d.scope ? { ...d, files: [] } : d;
    const k = key;
    inflight.current.add(k);
    try {
      const result = await p.onSend(said, {
        look,
        no_memory: from.noMem,
        ...(from.scope ? { scope_id: from.scope } : from.files.length > 0 ? { files: from.files } : {}),
        ...(p.quote ? { quote_turn: { turn_id: p.quote.turn_id, part: p.quote.part } } : {}),
      });
      if (result === 'kept') return;
      if (typeof result === 'object') return update(k, (cur) => ({ ...cur, scope: result.scope_id, files: cur.files.filter((f) => !from.files.some((s) => s.handle === f.handle)) }));
      update(k, (cur) => (result === 'sent' ? without(cur, from) : { ...cur, files: cur.files.filter((f) => !from.files.some((s) => s.handle === f.handle)) }));
      if (result === 'sent') {
        setTurnSeq((n) => n + 1);
        if (onScreen(k)) {
          setNote(null);
          p.onClearQuote?.();
        }
      }
    } finally {
      inflight.current.delete(k);
    }
  };
  /** Files picked, dropped or pasted join the draft of `k`, unless 此轮不记录 turned on or the tray filled meanwhile. */
  const take = (k: string | null, got: PickedHandle[], text: string | null) =>
    update(k, (cur) => {
      tell(k, cur.noMem ? noMemFiles : text);
      return cur.noMem ? cur : { ...cur, files: [...cur.files, ...got].slice(0, MAX_FILES) };
    });
  const addFile = async () => {
    const k = key;
    try {
      const h = await getBridge().files.pickFile({ purpose: 'scope_file' });
      if (h) take(k, [h], null);
    } catch (e) {
      tell(k, t('composer.attachFailed', { reason: reasonOf(e) }));
    }
  };
  /** Pasted images go as bytes (they have no path), every other file through the shell's drop handles. */
  const adopt = async (files: File[], pasted: boolean) => {
    const k = key;
    if (!canAttach) return setNote(noAttach);
    if (now.current.d.noMem) return setNote(noMemFiles);
    const f = getBridge().files;
    const asked = files.slice(0, Math.max(MAX_FILES - now.current.d.files.length, 0));
    const images = pasted ? asked.filter((x) => x.type.startsWith('image/')) : [];
    const fit = images.filter((x) => x.size <= MAX_IMAGE);
    const rest = asked.filter((x) => !images.includes(x));
    const got: DroppedHandle[] = [];
    let why: string | null = null;
    try {
      if (fit.length > 0 && f.adoptPasted) got.push(...(await f.adoptPasted(await Promise.all(fit.map(async (x) => ({ type: x.type, data: await x.arrayBuffer() }))))));
      if (rest.length > 0 && f.adoptDropped) got.push(...(await f.adoptDropped(rest)));
    } catch (e) {
      why = reasonOf(e);
    }
    const left = files.length - got.length;
    const reason = why ?? (files.length > asked.length ? t('composer.maxFilesShort', { max: MAX_FILES }) : images.length > fit.length ? t('composer.imageTooBig') : null);
    take(k, got, left > 0 ? (reason ? t('composer.notAttachedWhy', { count: left, reason }) : t('composer.notAttached', { count: left })) : null);
  };
  const plus: MenuItem[] = [
    { kind: 'item', label: t('composer.addFile'), disabled: !canAttach || d.noMem || d.files.length >= MAX_FILES, ...(!canAttach ? { reason: noAttach } : d.noMem ? { reason: noMemFiles } : d.files.length >= MAX_FILES ? { reason: t('composer.maxFiles', { max: MAX_FILES }) } : {}), onSelect: () => void addFile() },
    { kind: 'item', label: t('composer.attachLook'), checked: look, disabled: p.lookOff != null, ...(p.lookOff ? { reason: p.lookOff } : {}), onSelect: () => edit({ look: !d.look }) },
    { kind: 'item', label: t('composer.noMem'), checked: d.noMem, disabled: d.files.length > 0 || d.scope != null, ...(d.files.length > 0 || d.scope != null ? { reason: t('composer.noMemWithFiles') } : {}), onSelect: () => edit({ noMem: !d.noMem }) },
  ];
  const tray: TrayItem[] = [
    ...d.files.map((f, i) => ({
      key: f.handle,
      name: f.displayName,
      icon: IMAGE.test(f.displayName) ? ('g-image' as const) : ('g-file' as const),
      removeLabel: t('composer.removeFile', { name: f.displayName }),
      onRemove: () => {
        edit({ files: d.files.filter((_, j) => j !== i) });
        void getBridge().files.release?.(f.handle).catch(() => undefined);
      },
    })),
    ...(look ? [{ key: 'look', name: t('plugins:screen_reading'), icon: 'g-window' as const, flag: true, removeLabel: t('composer.removeLook'), onRemove: () => edit({ look: false }) }] : []),
    ...(d.noMem ? [{ key: 'nomem', name: t('composer.noMem'), icon: 'g-nomem' as const, flag: true, removeLabel: t('composer.cancelNoMem'), onRemove: () => edit({ noMem: false }) }] : []),
  ];
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const inactive = said === '' || p.sending || p.busy;
  const body = (
    <div className={styles.root}>
      {p.kernel && !noModel && (
        <div className={styles.kernel} role="alert">
          <span className={styles.flagMark} aria-hidden="true">
            ▲
          </span>
          <b>{t('composer.kernelNotReady')}</b>
          <span className={styles.cap}>{t('composer.kernelNameNotReady', { name: p.kernel.name })}</span>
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
      {note && <p className={styles.notice}>{note}</p>}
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
          label={t('composer.message')}
          look="capsule"
          autoGrow
          maxRows={5}
          value={d.text}
          placeholder={p.sideHint ? t('composer.sideHint') : t('composer.placeholder', { name: p.roleName })}
          onChange={(text) => edit({ text })}
          onKeyDown={onKey}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length === 0) return;
            // A clipboard with text too keeps its text paste.
            if (e.clipboardData.getData('text/plain') === '') e.preventDefault();
            void adopt(files, true);
          }}
        />
        <MicKey noMem={d.noMem} />
        <span className={styles.round}>
          <Menu label={t('composer.attach')} icon="g-plus" align="right" items={plus} />
        </span>
        <span className={styles.round} data-send="">
          <Btn variant={p.quietSend ? 'secondary' : 'primary'} tail="g-send" label={t('composer.send')} disabled={inactive} {...(p.busy ? { disabledReason: t('composer.waitOperator') } : said === '' ? { disabledReason: t('composer.typeFirst') } : {})} loading={p.sending} onClick={() => void send()}>
            {null}
          </Btn>
        </span>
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
      reason={t('composer.noModelReason')}
      action={{ label: t('composer.setUp'), onClick: () => navigate({ page: 'settings', group: 'kernel', item: 'svc' }) }}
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
