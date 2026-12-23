import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SayReplyTo, type SayRequest, type SayResult, type SaySurface } from '../../../../bridge';
import { get, post, seg } from '../../../../bridge/agentd';
import type { WireRuntimePublic } from '../../../../domain';
import { bridgeFailure, codeText } from '../../../../domain/errorText';
import { lookTarget } from '../../../../shell/desktopOps';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { pluginActions, usePluginTableRead, type PluginAction } from '../../../../shell/pluginTable';
import { usePlugins } from '../../../../shell/plugins';
import { useNoMicrophone } from '../../../../pages/settings/perms';
import { FeatureIcon, PalList, PalRow } from '../../../../ui/game';
import type { SentLine } from '../../bubble/useQuickInput';
import { usePresence } from '../../hooks/usePresence';
import { reasonOrOff, reasonText } from '../../reason';
import { readPresence } from '../../tags/presence';
import { Attached } from './Attached';
import { QuickInputBox, sayText, type SayFailure } from './QuickInputBox';
import { dropSay, type Attachment } from './selection';
import { close, edit, endRound, forgetRequest, send, useSend } from './sendStore';

/** How long after a restart agentd may stay unreachable before the restart counts as failed. */
const RESTART_WAIT_MS = 30_000;

/** Why no model can answer (`GET /character/runtime`'s chat route, the one `/say` uses, not ready), or why that could not be
 *  read (`unread`), read at open and on recheck; null while one can or nothing was read. */
function useNoModel() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [why, setWhy] = useState<{ reason: string; pluginOff?: boolean; unread?: boolean } | null>(null);
  const probe = (refresh: boolean) =>
    get<WireRuntimePublic>(`/character/runtime${refresh ? '?refresh=1' : ''}`).then(
      ({ routes: { chat: r } }) => {
        if (!r.ready && r.error && !r.error.endsWith('_pending')) {
          return { reason: codeText(r.error) ?? t('quickInput.noModel') };
        }
        return null;
      },
      (e) => {
        if (bridgeFailure(e).code === 'plugin_off') return { reason: t('quickInput.pluginOff'), pluginOff: true };
        console.error('character runtime read failed', e);
        return { reason: t('quickInput.runtimeUnread', { reason: reasonText(e) }), unread: true };
      },
    );
  useEffect(() => {
    let live = true;
    void probe(false).then((next) => live && setWhy(next));
    return () => {
      live = false;
    };
  }, []);
  return { why, recheck: () => probe(true).then(setWhy) };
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
  onSent: (text: string, since: number, line?: SentLine) => void;
}

/** 快速输入 through `desktop.say`: a sent line goes to `onSent`; a failed one stays with its reason and a fix. Without
 *  agentd or a model it opens as 未接入, before anything is sent. */
export function QuickInput({ role, kind, prefill, voice, recording = false, autoFocus, look, attachment, surface, replyTo, onDrop, onClose, onEnd, onSent }: QuickInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'userPlugins', 'appCommon', 'chat']);
  const bridge = getBridge();
  const { draft, sending, failure } = useSend();
  /** Still at its prefill: the kept text and its reason wait for the next plain box. */
  const [pristine, setPristine] = useState(prefill != null);
  useEffect(() => (pristine ? undefined : close), [pristine]);
  const text = pristine ? prefill! : draft;
  const setText = (t: string) => {
    setPristine(false);
    edit(t);
  };
  const [attach, setAttach] = useState(false);
  // A window toggled on before 屏幕识读 was turned off goes out no more.
  const attachOn = look && attach;
  /** The microphone or a restart failed. */
  const [trouble, setTrouble] = useState<SayFailure | null>(null);
  const error = trouble ?? (pristine ? null : (failure?.res ?? null));
  const clearError = () => {
    setTrouble(null);
    if (!pristine) useSend.setState({ failure: null });
  };
  /** 重启后台服务: asked, or done and waiting for agentd to answer. */
  const [restarting, setRestarting] = useState<'asked' | 'waiting' | null>(null);
  const [talking, setTalking] = useState(false);
  const talkingRef = useRef(false);
  talkingRef.current = talking;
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
      if (error?.code === 'plugin_off') clearError();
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
    clearError();
    setMissing(null);
    // The shell answers this panel's press with nothing and its hint card stays behind the open box, so the box says it.
    if (next && noMic) return setMissing(t('chat:actions.voiceNoMic'));
    setTalking(next);
    void bridge.desktop.action('talk', next ? 'start' : 'stop').catch((e: unknown) => {
      setTalking(false);
      const { code } = bridgeFailure(e);
      const detail = code === 'plugin_off' ? t('quickInput.pluginOff') : code === 'mic_denied' ? t('quickInput.micDenied') : t('quickInput.voiceFailed', { reason: reasonText(e) });
      setTrouble({ ok: false, reason: 'rejected', detail });
    });
  };

  useEffect(() => forgetRequest, [attachment, attach, look]);

  /** Sends the box by `go`; it stays with its reason when that fails. `said`: the line for the log. */
  const deliver = async (said: string, go: () => Promise<SayResult>, request?: SayRequest) => {
    if (useSend.getState().sending) return;
    if (pristine) setText(text);
    setTrouble(null);
    const since = Date.now();
    const out = await send(go, request);
    if (!out) return;
    if (out.open) onDrop?.();
    onSent(said, since, out.line && request ? { line: out.line, request } : undefined);
  };
  const say = (sent: SayRequest) => {
    const r = { ...sent, surface, ...(replyTo && { replyTo }) };
    void deliver(r.text, () => bridge.desktop.say(r).catch((e: unknown) => ({ ok: false, reason: 'rejected', detail: reasonText(e) })), r);
  };

  /** A picked 「/」 action: POST /plugins/<id>/actions/<action> with what it reads, or what it lacks under the box. */
  const runAction = ({ action: a, typed: words }: { action: PluginAction; typed: string }) => {
    const quote = attachment?.kind === 'selection' ? { text: attachment.text, app: attachment.app } : null;
    if (a.off) return setMissing(a.off);
    if (a.inputs.includes('typed') && !words) {
      setText(`/${a.label} `);
      return setMissing(t('userPlugins:quick.needTyped', { name: a.label }));
    }
    if (a.inputs.includes('selection') && !quote) return setMissing(t('userPlugins:quick.needSelection', { name: a.label }));
    void deliver(text.trim(), async () => {
      // An attached window goes unchecked here, as a line about it does: agentd and the shell check it before the capture.
      const target = !a.inputs.includes('screenshot')
        ? null
        : attachment?.kind === 'window'
          ? { window: { window_id: attachment.windowId, pid: attachment.pid, app: attachment.app, bundle_id: attachment.bundleId, title: attachment.title } }
          : await lookTarget();
      if (target && 'why' in target) return { ok: false, reason: 'rejected', detail: target.why };
      return post(`/plugins/${seg(a.plugin)}/actions/${seg(a.action)}`, {
        ...(a.inputs.includes('typed') && { typed: words }),
        ...(a.inputs.includes('selection') && quote && { quote }),
        ...(target && { look_window: target.window }),
      }).then(() => ({ ok: true }), (e: unknown) => ({ ok: false, reason: 'rejected', detail: reasonOrOff(e) }));
    });
  };

  const tableReason = tableFailed == null ? null : reasonText(tableFailed);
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
            onPress={() => runAction(m)}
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
      else if (key === 'Enter') runAction(matches[picked]!);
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
        setTrouble({ ok: false, reason: 'agentd', detail: t('agentd.restartFailed', { reason: reasonText(e) }) });
      },
    );
  };
  // Restarted: done once agentd was seen offline and answers again; the presence from before the restart proves nothing.
  useEffect(() => {
    if (restarting == null) return;
    if (offline) sawDown.current = true;
    else if (restarting === 'waiting' && sawDown.current) {
      setRestarting(null);
      clearError();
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
          clearError();
        },
        () => {
          if (!live) return;
          setRestarting(null);
          setTrouble({ ok: false, reason: 'agentd', detail: t('agentd.restartFailed', { reason: t('quickInput.restartNoAnswer') }) });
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
        ? { state: 'off' as const, title: t('plugins:light_ai'), reason: noModel.reason, action: { label: t('common:actions.turnOnInSettings'), onClick: () => settings({ page: 'features', item: 'plugins.light_ai' }) } }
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
        setText(t);
        setTrouble(null);
        setMissing(null);
        setFolded(false);
        setPick(0);
      }}
      menu={menu || unread || undefined}
      notice={missing}
      prefix={prefill}
      voice={voice ? { live: talking, onToggle: talk } : undefined}
      attachment={attachment && <Attached attachment={attachment} typed={text} sending={sending != null} onDrop={onDrop} onSend={say} />}
      blank={blank}
      attach={attachOn}
      onAttach={look && attachment?.kind !== 'window' ? setAttach : undefined}
      unlinked={unlinked}
      error={error}
      sending={sending != null}
      autoFocus={autoFocus}
      onSend={(r) => say(dropSay(r, attachment))}
      onClose={onClose}
      onEnd={onEnd && (() => {
        endRound();
        onEnd();
      })}
      restarting={restarting != null}
      onRestartBackend={restartBackend}
      onRecheck={() => {
        // As ⏎ would: a box left with nothing to say sends nothing.
        const said = sayText(text, prefill, blank);
        void recheckRuntime().then(() => {
          // An edit, a send, closing or a changed attachment since makes this one stale.
          if (useSend.getState().failure !== failure) return;
          if (failure?.request) say(failure.request);
          else if (said) say(dropSay({ text: said, attachWindow: attachOn }, attachment));
        });
      }}
      onOpenChat={() => {
        bridge.window.openMain(navRoute({ page: 'chat' }));
        onClose();
      }}
    />
  );
}
