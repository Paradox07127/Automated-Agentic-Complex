import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { IMAGE_FILE_TYPES, MAX_IMAGE_BYTES, MAX_SCOPE_FILES } from '../../../../protocol/ui-bridge/shell.mts';
import { getBridge, type DesktopState, type PickedHandle } from '../../bridge';
import type { DroppedHandle } from '../../bridge/adopt';
import { post, seg } from '../../bridge/agentd';
import type { RuntimeInfo } from '../../domain';
import { bridgeFailure, codeText } from '../../domain/errorText';
import { FixActions, OPS } from '../../features/fix';
import { navigate } from '../../shell/nav';
import { append, typeInto } from '../../shell/dictation';
import { keepsPage } from '../../shell/pageInUse';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Icon, IconBtn, Menu, TextArea, type MenuItem } from '../../ui';
import { PowerState } from '../../ui/game';
import { useNoMicrophone } from '../settings/perms';
import { AttachTray, type TrayItem } from './AttachTray';
import { reasonOf } from './reasons';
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
  /** Stable error code from the latest turn or send refusal. */
  modelError?: string | null;
  /** Pi lacks the key of its saved `provider`; `other` is a signed-in engine it could go back to. */
  piKey?: { provider: string; other: string | null } | null;
  /** Archived conversations cannot send; they offer 「恢复对话」. */
  history: boolean;
  /** agentd is busy and this topic is not her active one: agentd cannot make it active until she is done. */
  busy: boolean;
  /** Selected kernel when it is not ready (banner only: agentd picks the quick reply or the full kernel itself). */
  kernel: RuntimeInfo | null;
  /** Why that kernel is not ready, as agentd's runtime error code. */
  kernelError?: string | null;
  /** Text of a message that failed to send; kept for 「重新发送」. */
  failed: { text: string; reason: string; code?: string; options?: SendOptions } | null;
  sending: boolean;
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
  text: string;
  files: PickedHandle[];
  look: boolean;
  /** The scope the files of a kept line were made into, with their names; their handles are spent. */
  scope?: { id: string; names: string[] };
}

const EMPTY: Draft = { text: '', files: [], look: false };

/** Unsent drafts by topic id, for the life of the page. */
const drafts = new Map<string, Draft>();
keepsPage(() => drafts.size > 0);
/** Keys whose draft went on to another key: a character's no-topic-yet key to the topic her first line opened. */
const moved = new Map<string, string>();
const at = (k: string) => moved.get(k) ?? k;
const kept = (k: string) => drafts.get(at(k)) ?? EMPTY;
/** An empty draft is the same as none. */
const keep = (k: string, d: Draft) => (d.text === '' && d.files.length === 0 && !d.look && d.scope == null ? drafts.delete(at(k)) : drafts.set(at(k), d));

/** A deleted topic's draft goes, and the files picked for it are let go. */
export function dropDraft(topic: string) {
  for (const f of drafts.get(topic)?.files ?? []) void getBridge().files.release?.(f.handle);
  drafts.delete(topic);
}

/** The draft kept under `from` is `to`'s from now on, with what is typed under `from` or settled by a send from it later. */
export function moveDraft(from: string, to: string) {
  const d = drafts.get(from);
  if (d && !drafts.has(to)) drafts.set(to, d);
  drafts.delete(from);
  moved.set(from, to);
}

const NO_MODEL = new Set(['no_llm', 'missing_api_key', 'native_login_required', 'local_runtime_missing', 'credentials_rejected',
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable', 'pi_connection_missing']);

const IMAGE = new RegExp(`\\.(${IMAGE_FILE_TYPES.join('|')})$`, 'i');

/** A typing pause this long warms the quick session before 发送. */
const PREWARM_PAUSE_MS = 600;

/** agentd's text limit (invalid_text). */
export const MAX_TEXT = 8000;

/** The draft's files other than those the line took. */
const unsent = (cur: Draft, sent: Draft) => cur.files.filter((f) => !sent.files.some((s) => s.handle === f.handle));
/** The draft after its line went: the text only if it was not edited since, not the files or scope the line took, and 看一眼屏幕 if set since. */
const without = (cur: Draft, sent: Draft): Draft => ({
  text: cur.text === sent.text ? '' : cur.text,
  files: unsent(cur, sent),
  look: cur.look && !sent.look,
  ...(cur.scope && cur.scope !== sent.scope ? { scope: cur.scope } : {}),
});

/** 语音输入: records while held down, with the pointer or Space; `dictate` puts the words into the input. Off, it says why; with
 *  the voice plug-in off a click opens its card, without the microphone its permission row. */
function MicKey({ dictate }: { dictate: () => Promise<void> }) {
  const { t } = useTranslation(['surfaces', 'shell', 'chat', 'features']);
  const on = usePlugins().voice;
  const [voice, setVoice] = useState<DesktopState['pips']['voice'] | null>(null);
  useEffect(() => getBridge().desktop.onState((s) => setVoice(s.pips.voice)), []);
  const [held, setHeld] = useState(false);
  const noMic = useNoMicrophone();
  const holding = useRef(false);
  const hold = (on: boolean) => {
    holding.current = on;
    setHeld(on);
  };
  const start = () => {
    if (holding.current) return;
    hold(true);
    void dictate().catch((e: unknown) => {
      const { code, detail } = bridgeFailure(e);
      // Without an input nothing records, whatever the shell found missing first (it asks for the model before the microphone).
      if (noMic) {
        toast(t('chat:actions.voiceNoMic'), {
          severity: 'warning',
          action: { label: t('chat:actions.chooseMic'), onClick: () => navigate({ page: 'features', item: 'micDevice' }) },
        });
      } else if (code === 'declined' && detail) toast(detail, { severity: 'warning' });
      else {
        toast(t('chat:actions.voiceFailed'), {
          severity: 'warning',
          action: { label: t('features:fix.actions.copy_diagnostics'), onClick: () => void OPS['app.action copy_diagnostics']!().then(({ message, ...opts }) => toast(message, opts)) },
        });
      }
    }).finally(() => hold(false));
  };
  const stop = () => {
    if (!holding.current) return;
    hold(false);
    void getBridge().desktop.dictate('stop');
  };
  useEffect(() => {
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('blur', stop);
      stop();
    };
  }, []);
  useEffect(() => {
    if (!held) return;
    // Space may be let go after focus left the key.
    const up = (e: globalThis.KeyboardEvent) => e.key === ' ' && stop();
    window.addEventListener('keyup', up);
    return () => window.removeEventListener('keyup', up);
  }, [held]);
  const off = !on ? offReason('voice') : voice === 'denied' ? t('dock.micDenied') : voice !== 'on' ? t('dock.voiceOff') : null;
  const openOff = () => {
    if (!on) navigate(switchRoute('voice'));
    else if (voice === 'denied') navigate({ page: 'settings', group: 'privacy', item: 'microphone' });
  };
  return (
    <span
      className={styles.round}
      data-mic=""
      onClick={off ? openOff : undefined}
      onPointerDown={(e) => {
        if (off || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start();
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onBlur={stop}
      onKeyDown={(e) => {
        if (off || e.key !== ' ') return;
        e.preventDefault();
        if (!e.repeat) start();
      }}
      onKeyUp={(e) => {
        if (e.key !== ' ') return;
        e.preventDefault();
        stop();
      }}>
      <IconBtn icon="mic" label={held ? t('dock.talkHoldDraft') : t('shared.voiceInput')} pressed={held} disabled={off != null} disabledReason={off ?? undefined} />
    </span>
  );
}

/** Input area: kernel / model notices, send failure with the original text kept, quote, tray, then the input, 停止, 按住说话 and ＋; Enter sends. */
export function Composer(p: ComposerProps) {
  const { t, i18n } = useTranslation(['chat', 'common', 'plugins']);
  const noAttach = t('composer.noAttach', { reason: offReason('personal_agent') });
  const key = p.topicId;
  const [shown, setShown] = useState(key);
  const [d, setD] = useState(() => kept(key));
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
  const quoteNow = useRef(p.quote);
  quoteNow.current = p.quote;
  /** Topics whose send is in flight. */
  const inflight = useRef(new Set<string>());
  /** A take whose words are still to come: Enter waits for them. */
  const speaking = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // A kept draft mounts with the cursor before it.
  const mounted = useCallback((el: HTMLTextAreaElement | null) => {
    field.current = el;
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const [turnSeq, setTurnSeq] = useState(0);
  /** The topic and turn last warmed up for. */
  const prewarmed = useRef<string | null>(null);
  const warmKey = `${key}:${turnSeq}`;
  const onScreen = (k: string) => at(k) === at(now.current.key);
  /** Changes the draft of topic `k`, on screen or not; with the composer gone it stays in `drafts`. */
  const update = (k: string, change: (cur: Draft) => Draft) => {
    const next = change(onScreen(k) ? now.current.d : kept(k));
    keep(k, next);
    if (onScreen(k)) {
      now.current.d = next;
      setD(next);
    }
  };
  const tell = (k: string, text: string | null) => onScreen(k) && setNote(text);
  const edit = (next: Partial<Draft>) => update(key, (cur) => ({ ...cur, ...next }));
  useEffect(() => {
    if (p.history || d.text.trim() === '' || prewarmed.current === warmKey) return;
    // A failed warm-up changes nothing: the send that follows reports the same error.
    const t = setTimeout(() => {
      prewarmed.current = warmKey;
      void post('/chat/prewarm', {}).catch(() => {
        if (prewarmed.current === warmKey) prewarmed.current = null;
      });
    }, PREWARM_PAUSE_MS);
    return () => clearTimeout(t);
  }, [p.history, d.text, warmKey]);
  useEffect(() => {
    if (!p.draft || p.draft.topic !== key) return;
    // An example never replaces what the user typed.
    if (d.text.trim() === '') edit({ text: p.draft.text });
    else if (p.draft.add && p.draft.text !== '') edit({ text: `${d.text}\n${p.draft.text}` });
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
  const said = d.text.trim();
  const send = async () => {
    if (said === '' || p.sending || p.busy || speaking.current || inflight.current.has(key)) return;
    if ([...said].length > MAX_TEXT) return setNote(t('composer.tooLong', { max: MAX_TEXT }));
    // A kept scope goes in place of files; files picked since wait in the tray for the next line. With personal_agent off agentd
    // takes neither, so the line goes without them and they wait too.
    const withheld = !canAttach && (d.files.length > 0 || d.scope != null);
    const from: Draft = !canAttach ? { text: d.text, files: [], look: d.look } : d.scope ? { ...d, files: [] } : d;
    const waiting = canAttach && d.scope ? d.files.length : 0;
    const quoted = p.quote;
    const k = key;
    inflight.current.add(k);
    try {
      const result = await p.onSend(said, {
        look,
        ...(from.scope ? { scope_id: from.scope.id } : from.files.length > 0 ? { files: from.files } : {}),
        ...(quoted ? { quote_turn: { turn_id: quoted.turn_id, part: quoted.part } } : {}),
      });
      if (result === 'kept') return;
      if (typeof result === 'object') return update(k, (cur) => ({ ...cur, scope: from.scope ?? { id: result.scope_id, names: from.files.map((f) => f.displayName) }, files: unsent(cur, from) }));
      update(k, (cur) => (result === 'sent' ? without(cur, from) : { ...cur, files: unsent(cur, from) }));
      if (result === 'sent') {
        setTurnSeq((n) => n + 1);
        if (onScreen(k)) {
          setNote(withheld ? noAttach : waiting > 0 ? t('composer.filesWait', { count: waiting }) : null);
          const q = quoteNow.current;
          if (quoted && q?.turn_id === quoted.turn_id && q.part === quoted.part) p.onClearQuote?.();
        }
      }
    } finally {
      inflight.current.delete(k);
    }
  };
  /** Files picked, dropped or pasted join the draft of `k`; those the tray filled meanwhile has no room for are given back and
   *  counted with the `left` not attached before. */
  const take = (k: string, got: PickedHandle[], left: number, reason: string | null) =>
    update(k, (cur) => {
      const all = [...cur.files, ...got];
      const over = all.slice(MAX_SCOPE_FILES);
      for (const f of over) void getBridge().files.release?.(f.handle);
      const count = left + over.length;
      const why = reason ?? (over.length > 0 ? t('composer.maxFilesShort', { max: MAX_SCOPE_FILES }) : null);
      tell(k, count > 0 ? (why ? t('composer.notAttachedWhy', { count, reason: why }) : t('composer.notAttached', { count })) : null);
      return { ...cur, files: all.slice(0, MAX_SCOPE_FILES) };
    });
  const addFile = async () => {
    const k = key;
    try {
      const h = await getBridge().files.pickFile({ purpose: 'scope_file' });
      if (h) take(k, [h], 0, null);
    } catch (e) {
      tell(k, t('composer.attachFailed', { reason: reasonOf(e) }));
    }
  };
  /** Pasted images go as bytes (they have no path), every other file through the shell's drop handles. */
  const adopt = async (files: File[], pasted: boolean) => {
    const k = key;
    if (!canAttach) return setNote(noAttach);
    const f = getBridge().files;
    const asked = files.slice(0, Math.max(MAX_SCOPE_FILES - now.current.d.files.length, 0));
    const images = pasted ? asked.filter((x) => x.type.startsWith('image/')) : [];
    const fit = images.filter((x) => x.size <= MAX_IMAGE_BYTES);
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
    const reason = why ?? (files.length > asked.length ? t('composer.maxFilesShort', { max: MAX_SCOPE_FILES }) : images.length > fit.length ? t('composer.imageTooBig', { max: MAX_IMAGE_BYTES / 1024 / 1024 }) : null);
    take(k, got, left, left > 0 ? reason : null);
  };
  const dictate = async () => {
    const k = key;
    speaking.current = true;
    try {
      const said = await getBridge().desktop.dictate('start');
      if (field.current && onScreen(k)) typeInto(field.current, said);
      else update(k, (cur) => ({ ...cur, text: append(cur.text, said) }));
    } finally {
      speaking.current = false;
    }
  };
  const plus: MenuItem[] = [
    { kind: 'item', label: t('composer.addFile'), disabled: !canAttach || d.files.length >= MAX_SCOPE_FILES, reason: canAttach ? t('composer.maxFiles', { max: MAX_SCOPE_FILES }) : noAttach, onSelect: () => void addFile() },
    { kind: 'item', label: t('composer.attachLook'), checked: look, disabled: p.lookOff != null, reason: p.lookOff ?? undefined, onSelect: () => edit({ look: !d.look }) },
  ];
  const scopeNames = d.scope ? new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(d.scope.names) : '';
  const tray: TrayItem[] = [
    ...(d.scope
      ? [{
          key: `scope:${d.scope.id}`,
          name: scopeNames,
          icon: 'g-file' as const,
          removeLabel: t('composer.removeFile', { name: scopeNames }),
          onRemove: () => {
            const id = d.scope!.id;
            update(key, (cur) => ({ text: cur.text, files: cur.files, look: cur.look }));
            // An unrevoked scope still expires on its own.
            void post(`/agent/scopes/${seg(id)}/revoke`, {}).catch(() => {});
          },
        }]
      : []),
    ...d.files.map((f, i) => ({
      key: f.handle,
      name: f.displayName,
      icon: IMAGE.test(f.displayName) ? ('g-image' as const) : ('g-file' as const),
      removeLabel: t('composer.removeFile', { name: f.displayName }),
      onRemove: () => {
        edit({ files: d.files.filter((_, j) => j !== i) });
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
          ref={mounted}
          label={t('composer.message')}
          look="capsule"
          autoGrow
          value={d.text}
          placeholder={p.busy ? t('composer.waitOperator') : t('composer.placeholder')}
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
        {stop}
        <MicKey dictate={dictate} />
        <span className={styles.round}>
          <Menu label={t('composer.attach')} icon="g-plus" align="right" items={plus} />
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
