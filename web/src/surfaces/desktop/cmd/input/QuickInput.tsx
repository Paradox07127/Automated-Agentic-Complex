import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SayReplyTo, type SayRequest, type SayResult, type SaySurface } from '../../../../bridge';
import { get, post, seg } from '../../../../bridge/agentd';
import type { WireRuntimePublic } from '../../../../domain';
import { bridgeFailure, codeText, failureText } from '../../../../domain/errorText';
import { lookTarget } from '../../../../shell/desktopOps';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { pluginActions, usePluginTableOnce, type PluginAction } from '../../../../shell/pluginTable';
import { usePlugins } from '../../../../shell/plugins';
import { FeatureIcon, PalList, PalRow } from '../../../../ui/game';
import { usePresence } from '../../hooks/usePresence';
import { fakeDemo, readPresence } from '../../tags/presence';
import { Attached } from './Attached';
import { QuickInputBox, type SayFailure } from './QuickInputBox';
import { dropSay, type Attachment } from './selection';
import styles from './QuickInput.module.css';

/** How long 「你：…」 stays before native is asked to close the panel. */
const ECHO_MS = 2000;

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

/** A 「/」 line's actions: those whose name it starts with, with the words after the name as the typed text; else those whose
 *  name or plug-in holds what follows the 「/」. */
function slashed(actions: readonly PluginAction[], text: string): Array<{ action: PluginAction; typed: string }> {
  const body = text.slice(1);
  const named = actions.filter((a) => body === a.label || body.startsWith(`${a.label} `) || body.startsWith(`${a.label}\n`));
  if (named.length) return named.map((action) => ({ action, typed: body.slice(action.label.length).trim() }));
  const q = body.trim().toLowerCase();
  return actions.filter((a) => a.label.toLowerCase().includes(q) || a.pluginName.toLowerCase().includes(q)).map((action) => ({ action, typed: '' }));
}

export interface QuickInputProps {
  /** Character name. */
  role: string;
  /** capsule: nothing said yet; comm: the 通讯窗's input row. */
  kind: 'capsule' | 'comm';
  prefill?: string;
  /** Push-to-talk is on: 语音输入 shows. */
  voice?: boolean;
  /** Native records for 语音输入 (`dock.talking`). */
  recording?: boolean;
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
  /** 结束 in the 通讯窗's input row. */
  onEnd?: () => void;
  /** Given, a sent line goes here at once instead of echoing in place. */
  onSent?: (text: string) => void;
}

/** 快速输入 through `desktop.say`: a sent line echoes in place for 2 s; a failed one stays with its reason and a fix. Without
 *  agentd or a model it opens as 未接入, before anything is sent. */
export function QuickInput({ role, kind, prefill, voice, recording = false, autoFocus, look, initial, attachment, surface, replyTo, onDrop, onClose, onEnd, onSent }: QuickInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'userPlugins', 'appCommon']);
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
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const offline = readPresence(usePresence()).offline;
  // 「/」: the actions of the user's plug-ins that are on (shell/pluginTable.ts, the list ⌘K shows too).
  const slash = text.startsWith('/');
  const table = usePluginTableOnce(slash);
  const [folded, setFolded] = useState(false);
  const [pick, setPick] = useState(0);
  const [missing, setMissing] = useState<string | null>(null);
  const onActions = pluginActions(table).filter((a) => a.on);
  const matches = slash && table && !folded ? slashed(onActions, text) : null;
  const picked = matches ? Math.min(pick, matches.length - 1) : -1;
  const { why: noModel, recheck: recheckRuntime } = useNoModel();

  // AI 对话 turned on while the box is open: its off notice and a send refused for it no longer hold.
  const aiOn = usePlugins().light_ai;
  const wasOn = useRef(aiOn);
  useEffect(() => {
    if (aiOn && !wasOn.current) {
      void recheckRuntime();
      setError((e) => (e?.code === 'plugin_off' ? null : e));
    }
    wasOn.current = aiOn;
  }, [aiOn]);

  // Closed while it records: the recording ends and goes out as it would on the second click.
  useEffect(() => () => void (talkingRef.current && bridge.desktop.action('talk', 'stop').catch((e) => console.error('talk stop failed', e))), [bridge]);

  // Native also ends a recording itself (the microphone went, the silence after speech ran out): 语音输入 lets go with it.
  const recorded = useRef(recording);
  useEffect(() => {
    if (recorded.current && !recording) setTalking(false);
    recorded.current = recording;
  }, [recording]);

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
    const sentDraft = draft;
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
      // Retyped while it went out: the box now holds a newer line and attachment. Closed since: only the draft is left to clear.
      if (draft !== sentDraft) return;
      draft = '';
      if (!mounted.current) return;
      setError(null);
      onDrop?.();
      if (onSent) onSent(r.text);
      else setEcho(r.text);
    } else setError(res);
  };

  /** A picked 「/」 action: POST /plugins/<id>/actions/<action> with what it reads, or what it lacks under the box. */
  const runAction = async ({ action: a, typed: words }: { action: PluginAction; typed: string }) => {
    if (inFlight.current) return;
    const quote = attachment?.kind === 'selection' ? { text: attachment.text, app: attachment.app } : null;
    if (a.off) return setMissing(a.off);
    if (a.inputs.includes('typed') && !words) {
      draft = `/${a.label} `;
      setText(draft);
      return setMissing(t('userPlugins:quick.needTyped', { name: a.label }));
    }
    if (a.inputs.includes('selection') && !quote) return setMissing(t('userPlugins:quick.needSelection', { name: a.label }));
    const said = text.trim();
    const sentDraft = draft;
    inFlight.current = true;
    turn.current++;
    setSending(true);
    let failed: SayFailure | null = null;
    // An attached window goes unchecked here, as a line about it does: agentd and the shell check it before the capture.
    const target = !a.inputs.includes('screenshot')
      ? null
      : attachment?.kind === 'window'
        ? { window: { window_id: attachment.windowId, pid: attachment.pid, app: attachment.app, bundle_id: attachment.bundleId, title: attachment.title } }
        : await lookTarget();
    if (target && 'why' in target) failed = { ok: false, reason: 'rejected', detail: target.why };
    else {
      try {
        await post(`/plugins/${seg(a.plugin)}/actions/${seg(a.action)}`, {
          ...(a.inputs.includes('typed') && { typed: words }),
          ...(a.inputs.includes('selection') && quote && { quote }),
          ...(target && { look_window: target.window }),
        });
      } catch (e) {
        failed = { ok: false, reason: 'rejected', detail: failureText({ status: 0, ...bridgeFailure(e) }).text };
      }
    }
    inFlight.current = false;
    setSending(false);
    if (failed) return setError(failed);
    if (draft !== sentDraft) return;
    draft = '';
    if (!mounted.current) return;
    setError(null);
    onDrop?.();
    if (onSent) onSent(said);
    else setEcho(said);
  };

  const menu = matches && {
    node: (
      <PalList label={t('userPlugins:group')} empty={matches.length ? undefined : onActions.length ? t('userPlugins:quick.noMatch', { text: text.slice(1).trim() }) : t('userPlugins:quick.none')}>
        {matches.map((m, i) => (
          <PalRow
            key={m.action.key}
            id={`ef-slash-${i}`}
            selected={i === picked}
            disabled={m.action.off != null}
            icon={<FeatureIcon name="icon_magnifier" src={m.action.icon} size={18} state="off" />}
            label={m.action.label}
            hint={m.action.off ?? m.action.hint}
            onHover={() => setPick(i)}
            onPress={() => void runAction(m)}
          />
        ))}
      </PalList>
    ),
    onKey: (key: string) => {
      if (key === 'Escape') {
        setFolded(true);
        return true;
      }
      if (!matches.length) return false;
      if (key === 'ArrowDown' || key === 'ArrowUp') setPick(Math.min(Math.max(picked + (key === 'ArrowDown' ? 1 : -1), 0), matches.length - 1));
      else if (key === 'Enter') void runAction(matches[picked]!);
      else return false;
      return true;
    },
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
        setMissing(null);
        setFolded(false);
        setPick(0);
      }}
      menu={menu || undefined}
      notice={missing}
      prefix={prefill}
      voice={voice ? { live: talking, onToggle: talk } : undefined}
      attachment={attachment && <Attached attachment={attachment} typed={text} sending={sending} onDrop={() => onDrop?.()} onSend={(r) => void send(r)} />}
      blank={
        attachment?.kind === 'window'
          ? t('appCommon:look.ask')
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
      onEnd={onEnd}
      onRestartBackend={restartBackend}
      onRecheck={() => {
        const t = ++turn.current;
        void recheckRuntime().then(() => {
          if (t === turn.current) void send(last.current ?? typed({ text: text.trim(), attachWindow: attachOn }));
        });
      }}
      onOpenChat={() => {
        bridge.window.openMain(navRoute({ page: 'chat' }));
        onClose(false);
      }}
    />
  );
}
