import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SayReplyTo, type SayRequest, type SayResult, type SaySurface } from '../../../../bridge';
import { get } from '../../../../bridge/agentd';
import type { WireRuntimePublic } from '../../../../domain';
import { bridgeFailure, codeText, failureText } from '../../../../domain/errorText';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { usePresence } from '../../hooks/usePresence';
import { fakeDemo, readPresence } from '../../tags/presence';
import { Attached } from './Attached';
import { QuickInputBox, type SayFailure } from './QuickInputBox';
import { dropSay, type Attachment } from './selection';
import styles from './QuickInput.module.css';

/** How long 「你：…」 stays before native is asked to close the panel. */
export const ECHO_MS = 2000;

/** The unsent text, kept in the page while native closes and reopens the panel; only a sent line clears it. */
let draft = '';

/** Why no model can answer (`GET /character/runtime`'s chat route, the one `/say` uses, not ready), read at open and on recheck; null
 *  while one can or nothing was read. */
function useNoModel() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [why, setWhy] = useState<{ reason: string; pluginOff?: boolean } | null>(null);
  const probe = (refresh: boolean) => {
    const demo = fakeDemo();
    const qs = [refresh ? 'refresh=1' : '', demo ? `demo=${demo}` : ''].filter(Boolean).join('&');
    return get<WireRuntimePublic>(`/character/runtime${qs ? `?${qs}` : ''}`).then(
      ({ routes: { chat: r } }) => {
        if (!r.ready && r.error && !r.error.endsWith('_pending')) {
          return { reason: codeText(r.error) ?? t('quickInput.noModel') };
        }
        return null;
      },
      (e) => {
        if (bridgeFailure(e).code === 'plugin_off') return { reason: t('quickInput.pluginOff'), pluginOff: true };
        console.error('character runtime read failed', e);
        return null;
      },
    );
  };
  useEffect(() => {
    let live = true;
    void probe(false).then((next) => live && setWhy(next));
    return () => {
      live = false;
    };
  }, []);
  const recheck = async () => {
    const next = await probe(true);
    setWhy(next);
  };
  return { why, recheck };
}

export interface QuickInputProps {
  /** Character name. */
  role: string;
  /** capsule: nothing said yet; comm: the 通讯窗's input row. */
  kind: 'capsule' | 'comm';
  prefill?: string;
  /** Push-to-talk is on: 语音输入 shows. */
  voice?: boolean;
  autoFocus: boolean;
  /** 屏幕识读 is on: 附上当前窗口 shows. */
  look: boolean;
  /** Preview preset: the text and error a demo starts with. */
  initial?: { text: string; error: SayFailure };
  /** What it opened with; a scope goes with every line sent from it. */
  attachment?: Attachment | null;
  /** The entry every line from it is sent as. */
  surface: SaySurface;
  /** The line or thought of hers every line from it answers. */
  replyTo?: SayReplyTo;
  /** ✕ on the attachment. */
  onDrop?: () => void;
  /** Esc, ⌘J, or the echo ended: native hides the panel. `sent` is true after the echo. */
  onClose: (sent: boolean) => void;
  /** Given, a sent line goes here at once instead of echoing in place. */
  onSent?: (text: string) => void;
}

/** 快速输入 through `desktop.say`: a sent line echoes in place for 2 s; a failed one stays with its reason and a fix. Without
 *  agentd or a model it opens as 未接入, before anything is sent. */
export function QuickInput({ role, kind, prefill, voice, autoFocus, look, initial, attachment, surface, replyTo, onDrop, onClose, onSent }: QuickInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const bridge = getBridge();
  const [text, setText] = useState(initial?.text ?? prefill ?? draft);
  const [attach, setAttach] = useState(false);
  // A window toggled on before 屏幕识读 was turned off goes out no more.
  const attachOn = look && attach;
  const [error, setError] = useState<SayFailure | null>(initial?.error ?? null);
  const [sending, setSending] = useState(false);
  const [echo, setEcho] = useState<string | null>(null);
  const [talking, setTalking] = useState(false);
  const talkingRef = useRef(false);
  talkingRef.current = talking;
  /** The last request sent, which 重新检测 sends again. */
  const last = useRef<SayRequest | null>(null);
  const inFlight = useRef(false);
  /** Bumped by an edit, a send and closing: a 重新检测 whose probe returns after one sends nothing. */
  const turn = useRef(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const offline = readPresence(usePresence()).offline;
  const { why: noModel, recheck: recheckRuntime } = useNoModel();

  // Closed while it records: the recording ends and goes out as it would on the second click.
  useEffect(() => () => void (talkingRef.current && bridge.desktop.action('talk', 'stop').catch((e) => console.error('talk stop failed', e))), [bridge]);

  const talk = () => {
    const next = !talking;
    setTalking(next);
    setError(null);
    void bridge.desktop.action('talk', next ? 'start' : 'stop').catch((e: unknown) => {
      setTalking(false);
      const f = bridgeFailure(e);
      const detail =
        f.code === 'plugin_off'
          ? t('quickInput.pluginOff')
          : f.code === 'mic_denied'
            ? t('quickInput.micDenied')
            : t('quickInput.voiceFailed', { reason: failureText({ status: 0, ...f }).text });
      setError({ ok: false, reason: 'rejected', detail });
    });
  };

  useEffect(() => {
    if (echo == null) return;
    const t = setTimeout(() => closeRef.current(true), ECHO_MS);
    return () => clearTimeout(t);
  }, [echo]);

  // A removed attachment or a changed toggle makes the last request stale: 重新检测 then builds one from the box.
  useEffect(() => {
    last.current = null;
    return () => void turn.current++;
  }, [attachment, attach, look]);

  const typed = (r: SayRequest): SayRequest => dropSay(r, attachment);

  const send = async (sent: SayRequest) => {
    if (inFlight.current) return;
    inFlight.current = true;
    turn.current++;
    const r = { ...sent, surface, ...(replyTo && { replyTo }) };
    last.current = r;
    setSending(true);
    let res: SayResult;
    try {
      res = await bridge.desktop.say(r);
    } catch (e) {
      res = { ok: false, reason: 'rejected', detail: failureText({ status: 0, ...bridgeFailure(e) }).text };
    }
    inFlight.current = false;
    setSending(false);
    if (res.ok) {
      draft = '';
      setError(null);
      onDrop?.();
      if (onSent) onSent(r.text);
      else setEcho(r.text);
    } else setError(res);
  };

  const restartBackend = () =>
    void bridge.supervisor.restart('agentd').then(
      () => setError(null),
      (e: unknown) => setError({ ok: false, reason: 'agentd', detail: t('quickInput.restartFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }) }),
    );
  const settings = (target: NavTarget) => {
    bridge.window.openMain(navRoute(target));
    onClose(false);
  };
  const unlinked = offline
    ? { state: 'unlinked' as const, title: t('agentd.noResponse'), reason: t('quickInput.notSentKept'), action: { label: t('common:actions.restartBackgroundService'), onClick: restartBackend } }
    : noModel != null
      ? noModel.pluginOff
        ? { state: 'off' as const, title: t('plugins:light_ai'), reason: noModel.reason, action: { label: t('common:actions.turnOnInSettings'), onClick: () => settings({ page: 'settings', group: 'perm', item: 'plugins.light_ai' }) } }
        : { state: 'unlinked' as const, title: t('quickInput.noModelTitle'), reason: noModel.reason, action: { label: t('common:actions.goToSettings'), onClick: () => settings({ page: 'settings', group: 'kernel', item: 'svc' }) } }
      : undefined;

  if (echo != null)
    return (
      <p className={styles.echo} role="status" data-region="">
        <span className={styles.you}>{t('quickInput.youSaid')}</span>
        {echo}
      </p>
    );
  return (
    <QuickInputBox
      role={role}
      kind={kind}
      text={text}
      onText={(t) => {
        draft = t;
        turn.current++;
        setText(t);
        setError(null);
      }}
      prefix={prefill}
      voice={voice ? { live: talking, onToggle: talk } : undefined}
      attachment={attachment && <Attached attachment={attachment} typed={text} sending={sending} onDrop={() => onDrop?.()} onSend={(r) => void send(r)} />}
      blank={
        attachment?.kind === 'window'
          ? t('quickInput.lookWindow')
          : attachment?.kind === 'scope' && (attachment.scopeId || attachment.items?.length)
            ? t('quickInput.lookThese')
            : undefined
      }
      attach={attachOn}
      attachDisabled={attachment?.kind === 'window'}
      onAttach={look ? setAttach : undefined}
      unlinked={unlinked}
      error={error}
      sending={sending}
      autoFocus={autoFocus}
      onSend={(r) => void send(typed(r))}
      onClose={() => onClose(false)}
      onRestartBackend={restartBackend}
      onRecheck={() => {
        const t = ++turn.current;
        void recheckRuntime().then(() => {
          if (t === turn.current) void send(last.current ?? typed({ text: text.trim(), attachWindow: attachOn, noMemory: false }));
        });
      }}
      onOpenChat={() => {
        bridge.window.openMain(navRoute({ page: 'chat' }));
        onClose(false);
      }}
    />
  );
}
