import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SayReplyTo, type SayRequest, type SayResult, type SaySurface } from '../../../../bridge';
import { AgentdCallError, get, post, seg } from '../../../../bridge/agentd';
import type { WireRuntimePublic } from '../../../../domain';
import { bridgeFailure, codeText, failureText } from '../../../../domain/errorText';
import { lookTarget } from '../../../../shell/desktopOps';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { pluginActions, usePluginTableRead, type PluginAction } from '../../../../shell/pluginTable';
import { usePlugins } from '../../../../shell/plugins';
import { useNoMicrophone } from '../../../../pages/settings/perms';
import { FeatureIcon, PalList, PalRow } from '../../../../ui/game';
import { usePresence } from '../../hooks/usePresence';
import { fakeDemo, readPresence } from '../../tags/presence';
import { Attached } from './Attached';
import { QuickInputBox, sayText, type SayFailure } from './QuickInputBox';
import { dropSay, type Attachment } from './selection';

/** How long after a restart agentd may stay unreachable before the restart counts as failed. */
const RESTART_WAIT_MS = 30_000;

/** The unsent text, kept in the page while native closes and reopens the panel; only a sent line clears it. */
let draft = '';
/** The draft a line now going out was sent from: a box opened meanwhile does not offer it again. */
let outgoing: string | null = null;
/** A line that failed after its box closed, with its draft untouched since: the plain box open now, or the next one, shows it. */
let failedSend: { draft: string; res: SayFailure } | null = null;
/** The open plain box's way to take `failedSend` in. */
let showFailure: ((f: { draft: string; res: SayFailure }) => void) | null = null;
/** Bumped by 结束: a line that returns after it does not go back into the ended conversation. */
let ends = 0;

/** Why no model can answer (`GET /character/runtime`'s chat route, the one `/say` uses, not ready), or why that could not be
 *  read (`unread`), read at open and on recheck; null while one can or nothing was read. */
function useNoModel() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [why, setWhy] = useState<{ reason: string; pluginOff?: boolean; unread?: boolean } | null>(null);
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
        const reason = e instanceof AgentdCallError ? failureText(e).text : failureText({ status: 0, ...bridgeFailure(e) }).text;
        return { reason: t('quickInput.runtimeUnread', { reason }), unread: true };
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

/** A 「/」 line's actions: those whose name it starts with, the longest name first, with the words after the name as the typed
 *  text; else those whose name or plug-in holds what follows the 「/」. */
function slashed(actions: readonly PluginAction[], text: string): Array<{ action: PluginAction; typed: string }> {
  const body = text.slice(1);
  const named = actions.filter((a) => body === a.label || body.startsWith(`${a.label} `) || body.startsWith(`${a.label}\n`));
  named.sort((a, b) => b.label.length - a.label.length);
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
  /** Esc or ⌘J: native hides the panel. */
  onClose: () => void;
  /** 结束 in the 通讯窗's input row. */
  onEnd?: () => void;
  /** A sent line goes here at once, with when it went out. */
  onSent: (text: string, since: number) => void;
}

/** 快速输入 through `desktop.say`: a sent line goes to `onSent`; a failed one stays with its reason and a fix. Without
 *  agentd or a model it opens as 未接入, before anything is sent. */
export function QuickInput({ role, kind, prefill, voice, recording = false, autoFocus, look, initial, attachment, surface, replyTo, onDrop, onClose, onEnd, onSent }: QuickInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'userPlugins', 'appCommon', 'chat']);
  const bridge = getBridge();
  const [text, setText] = useState(initial?.text ?? prefill ?? (draft === outgoing ? '' : draft));
  const [attach, setAttach] = useState(false);
  // A window toggled on before 屏幕识读 was turned off goes out no more.
  const attachOn = look && attach;
  const [error, setError] = useState<SayFailure | null>(initial?.error ?? (prefill == null && failedSend?.draft === draft ? failedSend.res : null));
  const [sending, setSending] = useState(false);
  /** 重启后台服务: asked, or done and waiting for agentd to answer. */
  const [restarting, setRestarting] = useState<'asked' | 'waiting' | null>(null);
  const [talking, setTalking] = useState(false);
  const talkingRef = useRef(false);
  talkingRef.current = talking;
  /** The last request sent, which 重新检测 sends again. */
  const last = useRef<SayRequest | null>(null);
  const inFlight = useRef(false);
  /** Bumped by an edit, a send and closing: a 重新检测 whose probe returns after one sends nothing. */
  const turn = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const show = (f: { draft: string; res: SayFailure }) => {
      setText(f.draft);
      setError(f.res);
    };
    // A prefilled box keeps its prefix: the failed line waits for the next plain box.
    if (prefill == null) showFailure = show;
    return () => {
      mounted.current = false;
      if (showFailure === show) showFailure = null;
    };
  }, []);
  const offline = readPresence(usePresence()).offline;
  // 「/」: the actions of the user's plug-ins that are on (shell/pluginTable.ts, the list ⌘K shows too).
  const slash = text.startsWith('/');
  const { table, failed: tableFailed, retry: rereadTable } = usePluginTableRead(slash);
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

  const noMic = useNoMicrophone();
  const talk = () => {
    const next = !talking;
    setError(null);
    setMissing(null);
    // The shell answers this panel's press with nothing and its hint card stays behind the open box, so the box says it.
    if (next && noMic) return setMissing(t('chat:actions.voiceNoMic'));
    setTalking(next);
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

  // A removed attachment or a changed toggle makes the last request stale: 重新检测 then builds one from the box.
  useEffect(() => {
    last.current = null;
    return () => void turn.current++;
  }, [attachment, attach, look]);

  const typed = (r: SayRequest): SayRequest => dropSay(r, attachment);

  const send = async (sent: SayRequest) => {
    if (inFlight.current) return;
    const since = Date.now();
    inFlight.current = true;
    turn.current++;
    const r = { ...sent, surface, ...(replyTo && { replyTo }) };
    last.current = r;
    const sentDraft = draft;
    const era = ends;
    outgoing = sentDraft;
    failedSend = null;
    setSending(true);
    let res: SayResult;
    try {
      res = await bridge.desktop.say(r);
    } catch (e) {
      res = { ok: false, reason: 'rejected', detail: failureText({ status: 0, ...bridgeFailure(e) }).text };
    }
    outgoing = null;
    inFlight.current = false;
    setSending(false);
    if (res.ok) {
      // Retyped while it went out: the box now holds a newer line and attachment. Closed or reopened since: the line still goes to the log.
      const retyped = draft !== sentDraft;
      if (!retyped) draft = '';
      if (era !== ends) return;
      if (retyped || !mounted.current) return onSent(r.text, since);
      setError(null);
      onDrop?.();
      onSent(r.text, since);
    } else if (!mounted.current && draft === sentDraft) {
      failedSend = { draft: sentDraft, res };
      showFailure?.(failedSend);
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
    const since = Date.now();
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
        const detail = !(e instanceof AgentdCallError)
          ? failureText({ status: 0, ...bridgeFailure(e) }).text
          : e.code === 'plugin_off'
            ? t('quickInput.pluginOff')
            : failureText(e).text;
        failed = { ok: false, reason: 'rejected', detail };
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
    onSent(said, since);
  };

  const tableReason = tableFailed == null ? null : tableFailed instanceof AgentdCallError ? failureText(tableFailed).text : failureText({ status: 0, ...bridgeFailure(tableFailed) }).text;
  // Until the list reads, ⏎ sends the 「/」 line nowhere: it is meant for an action, not for her.
  const unread = slash && !table && !folded && {
    node: <PalList label={t('userPlugins:group')} empty={tableReason == null ? t('userPlugins:quick.loading') : t('userPlugins:quick.readFailed', { reason: tableReason })} />,
    onKey: (key: string) => {
      if (key === 'Escape') setFolded(true);
      else if (key === 'Enter') {
        if (tableReason != null) rereadTable();
      } else return false;
      return true;
    },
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

  /** agentd was seen offline since 重启后台服务 was asked. */
  const sawDown = useRef(false);
  const restartBackend = () => {
    if (restarting) return;
    sawDown.current = false;
    setRestarting('asked');
    void bridge.supervisor.restart('agentd').then(
      () => setRestarting('waiting'),
      (e: unknown) => {
        setRestarting(null);
        setError({ ok: false, reason: 'agentd', detail: t('agentd.restartFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }) });
      },
    );
  };
  // Restarted: done once agentd was seen offline and answers again; the presence from before the restart proves nothing.
  useEffect(() => {
    if (restarting == null) return;
    if (offline) sawDown.current = true;
    else if (restarting === 'waiting' && sawDown.current) {
      setRestarting(null);
      setError(null);
    }
  }, [restarting, offline]);
  // Not back by RESTART_WAIT_MS, or a restart too quick for native to see it offline: one read of agentd decides.
  useEffect(() => {
    if (restarting !== 'waiting') return;
    let live = true;
    const timer = setTimeout(() => {
      void get('/character/runtime').then(
        () => {
          if (!live) return;
          setRestarting(null);
          setError(null);
        },
        () => {
          if (!live) return;
          setRestarting(null);
          setError({ ok: false, reason: 'agentd', detail: t('agentd.restartFailed', { reason: t('quickInput.restartNoAnswer') }) });
        },
      );
    }, RESTART_WAIT_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [restarting, t]);
  const settings = (target: NavTarget) => {
    bridge.window.openMain(navRoute(target));
    onClose();
  };
  const unlinked = offline
    ? { state: 'unlinked' as const, title: t('agentd.noResponse'), reason: restarting ? t('quickInput.restarting') : t('quickInput.notSentKept'), action:{ label: t('common:actions.restartBackgroundService'), onClick: restartBackend } }
    : noModel != null
      ? noModel.unread
        ? { state: 'unlinked' as const, title: t('quickInput.runtimeUnreadTitle'), reason: noModel.reason, action: { label: t('common:actions.retry'), onClick: () => void recheckRuntime() } }
        : noModel.pluginOff
        ? { state: 'off' as const, title: t('plugins:light_ai'), reason: noModel.reason, action: { label: t('common:actions.turnOnInSettings'), onClick: () => settings({ page: 'settings', group: 'perm', item: 'plugins.light_ai' }) } }
        : { state: 'unlinked' as const, title: t('quickInput.noModelTitle'), reason: noModel.reason, action: { label: t('common:actions.goToSettings'), onClick: () => settings({ page: 'settings', group: 'kernel', item: 'svc' }) } }
      : undefined;

  const blank =
    attachment?.kind === 'window'
      ? t('appCommon:look.ask')
      : attachment?.kind === 'scope' && (attachment.scopeId || attachment.items?.length)
        ? t('quickInput.lookThese')
        : undefined;
  return (
    <QuickInputBox
      role={role}
      kind={kind}
      text={text}
      onText={(t) => {
        draft = t;
        failedSend = null;
        turn.current++;
        setText(t);
        setError(null);
        setMissing(null);
        setFolded(false);
        setPick(0);
      }}
      menu={menu || unread || undefined}
      notice={missing}
      prefix={prefill}
      voice={voice ? { live: talking, onToggle: talk } : undefined}
      attachment={attachment && <Attached attachment={attachment} typed={text} sending={sending} onDrop={() => onDrop?.()} onSend={(r) => void send(r)} />}
      blank={blank}
      attach={attachOn}
      attachDisabled={attachment?.kind === 'window'}
      onAttach={look ? setAttach : undefined}
      unlinked={unlinked}
      error={error}
      sending={sending}
      autoFocus={autoFocus}
      onSend={(r) => void send(typed(r))}
      onClose={onClose}
      onEnd={onEnd && (() => {
        ends++;
        onEnd();
      })}
      restarting={restarting != null}
      onRestartBackend={restartBackend}
      onRecheck={() => {
        const t = ++turn.current;
        // As ⏎ would: a box left with nothing to say sends nothing.
        const said = sayText(text, prefill, blank);
        void recheckRuntime().then(() => {
          if (t !== turn.current) return;
          if (last.current) void send(last.current);
          else if (said) void send(typed({ text: said, attachWindow: attachOn }));
        });
      }}
      onOpenChat={() => {
        bridge.window.openMain(navRoute({ page: 'chat' }));
        onClose();
      }}
    />
  );
}
