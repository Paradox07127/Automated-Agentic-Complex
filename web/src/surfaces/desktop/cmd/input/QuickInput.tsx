import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SayReplyTo, type SayRequest, type SayResult, type SaySurface } from '../../../../bridge';
import { get, post, seg } from '../../../../bridge/agentd';
import type { SayResponse } from '../../../../bridge/agentd-routes.generated';
import type { WireRuntimePublic } from '../../../../domain';
import { useAgentdConnection, useBackendRecovering, useRuntimeSnapshot } from '../../../../data/runtimeSnapshot';
import { bridgeFailure, codeText } from '../../../../domain/errorText';
import { lookTarget } from '../../../../shell/desktopOps';
import { append, typeInto, useDictation } from '../../../../shell/dictation';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { pluginActions, usePluginTableRead, type PluginAction } from '../../../../shell/pluginTable';
import { usePlugins } from '../../../../shell/plugins';
import { FeatureIcon, PalRow } from '../../../../ui/game';
import { sentLine, type SentLine } from '../../bubble/useQuickInput';
import { usePresence } from '../../hooks/usePresence';
import { reasonOrOff, reasonText } from '../../reason';
import { Attached } from './Attached';
import { PalList } from './PalList';
import { QuickInputBox, sayText } from './QuickInputBox';
import { dropSay, type Attachment } from './selection';
import { close, edit, endRound, forgetRequest, send, useSend } from './sendStore';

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

/** The actions whose name a 「/」 line starts with, the longest name first, with the words after it. */
function namedBy(actions: readonly PluginAction[], text: string): Array<{ action: PluginAction; typed: string }> {
  const body = text.slice(1);
  return actions.filter((a) => body === a.label || body.startsWith(`${a.label} `) || body.startsWith(`${a.label}\n`))
    .sort((a, b) => b.label.length - a.label.length).map((action) => ({ action, typed: body.slice(action.label.length).trim() }));
}

/** A 「/」 line's actions: those whose name it starts with, the longest name first, with the words after the name as the typed
 *  text; else those whose name or plug-in holds what follows the 「/」. */
function slashed(actions: readonly PluginAction[], text: string): Array<{ action: PluginAction; typed: string }> {
  const named = namedBy(actions, text), body = text.slice(1);
  if (named.length) return named;
  const q = body.trim().toLowerCase();
  return actions.filter((a) => a.label.toLowerCase().includes(q) || a.pluginName.toLowerCase().includes(q)).map((action) => ({ action, typed: '' }));
}

export interface QuickInputProps {
  /** Character name. */
  role: string;
  /** capsule: nothing said yet; row: the talk window's input row. */
  kind: 'capsule' | 'row';
  prefill?: string;
  /** Push-to-talk is on: 语音输入 shows. */
  voice?: boolean;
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
  /** 停止 while she says something. */
  stop?: ReactNode;
  /** 结束 in the talk window's input row. */
  onEnd?: () => void;
  /** A sent line goes here at once, with when it went out. */
  onSent: (text: string, since: number, line?: SentLine) => void;
}

/** 快速输入 through `desktop.say`: a sent line goes to `onSent`; a failed one stays with its reason and a fix. Without
 *  agentd or a model it opens as 未接入, before anything is sent. */
export function QuickInput({ role, kind, prefill, voice, autoFocus, look, attachment, surface, replyTo, onDrop, onClose, stop, onEnd, onSent }: QuickInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'userPlugins', 'appCommon', 'chat', 'features']);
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
  const error = pristine ? null : (failure?.res ?? null);
  const clearError = () => {
    if (!pristine) useSend.setState({ failure: null });
  };
  const presence = usePresence();
  const offline = presence?.offline === true;
  /** The program that answers in her place and gets what is typed. */
  const pilot = presence?.answering ?? null;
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

  const typed = (text: string) => {
    setText(text);
    setMissing(null);
    setFolded(false);
    setPick(0);
  };

  const field = useRef<HTMLTextAreaElement>(null);
  // Closed while it records, the box is gone: the words join the kept text.
  const mic = useDictation((said) => {
    if (field.current) typeInto(field.current, said);
    else edit(append(useSend.getState().draft, said));
  }, (e, noMic) => {
    const { code, detail } = bridgeFailure(e);
    setMissing(noMic ? t('chat:actions.voiceNoMic') : t('quickInput.voiceFailed', { reason: code === 'declined' && detail ? detail : reasonText(e) }));
  });
  useEffect(() => {
    if (mic.state !== 'held') return;
    clearError();
    setMissing(null);
  }, [mic.state]);

  useEffect(() => forgetRequest, [attachment, attach, look]);

  const leave = useRef((_from: 'outside' | 'hotkey') => {});
  leave.current = (from) => {
    if (from === 'hotkey' || (kind === 'capsule' && !text && !attachment && !attachOn && !failure && !mic.live.current)) onClose();
  };
  useEffect(() => bridge.desktop.onCommand((c) => {
    if (c.kind === 'leaveInput') leave.current(c.from);
  }), []);

  /** Sends the box by `go`; it stays with its reason when that fails. `said`: the line for the log. */
  const deliver = async (said: string, go: () => Promise<SayResult>, request?: SayRequest, apart?: boolean) => {
    if (useSend.getState().sending) return;
    if (mic.live.current) return mic.end();
    if (pristine) {
      apart = false; // the prefill is this box's, not a draft to keep
      setText(text);
    }
    const since = Date.now();
    const out = await send(go, request, apart);
    if (!out) return;
    if (out.open) onDrop?.();
    onSent(said, since, sentLine(out, request));
  };
  /** `apart`: a line of its own, which leaves what is in the box. */
  const say = (sent: SayRequest, apart = false) => {
    // A selection's action and a drop carry what was selected or dropped in `text`, which is for her alone.
    const answering = apart || attachment?.kind === 'scope' ? '' : sent.answering ?? presence?.answering_id ?? '';
    const r = { ...sent, answering, surface, ...(replyTo && { reply_to: replyTo }) };
    void deliver(r.text, () => bridge.desktop.say(r).catch((e: unknown) => ({ ok: false, reason: 'rejected', detail: reasonText(e) })), r, apart);
  };

  /** A picked 「/」 action: POST /plugins/<id>/actions/<action> with what it reads, or what it lacks under the box. */
  const runAction = ({ action: a, typed: words }: { action: PluginAction; typed: string }) => {
    const quote = attachment?.kind === 'selection' ? { text: attachment.text, app: attachment.app } : null;
    if (a.off) return setMissing(a.off);
    if (a.inputs.includes('typed') && !words) {
      setText(`/${a.label} `);
      return setMissing(t('userPlugins:quick.needTyped', { name: a.label }));
    }
    if (a.inputs.includes('selection') && !quote) return setMissing(t('userPlugins:quick.needSelection'));
    void deliver(text.trim(), async () => {
      // An attached window goes unchecked here, as a line about it does: agentd and the shell check it before the capture.
      const target = !a.inputs.includes('screenshot')
        ? null
        : attachment?.kind === 'window'
          ? { window: { window_id: attachment.windowId, pid: attachment.pid, app: attachment.app, bundle_id: attachment.bundleId, title: attachment.title } }
          : await lookTarget();
      if (target && 'why' in target) return { ok: false, reason: 'rejected', detail: target.why };
      return post<Extract<SayResponse, { line_id: string }>>(`/plugins/${seg(a.plugin)}/actions/${seg(a.action)}`, {
        ...(a.inputs.includes('typed') && { typed: words }),
        ...(a.inputs.includes('selection') && quote && { quote }),
        ...(target && { look_window: target.window }),
      }).then((r) => ({ ok: true, line: r.line_id, conversation: r.conversation_id ?? undefined, cursor: r.accepted_cursor, quiet: r.quiet }), (e: unknown) => ({ ok: false, reason: 'rejected', detail: reasonOrOff(e) }));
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
            icon={<FeatureIcon name="component" src={m.action.icon} size={18} state="off" />}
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
      if (!matches.length) {
        // Meant for a plug-in that is off, it goes nowhere: `runAction` says why.
        const off = key === 'Enter' && namedBy(pluginActions(table), text)[0];
        if (off) runAction(off);
        return !!off;
      }
      if (key === 'ArrowDown' || key === 'ArrowUp') setPick(Math.min(Math.max(picked + (key === 'ArrowDown' ? 1 : -1), 0), matches.length - 1));
      else if (key === 'Enter') runAction(matches[picked]!);
      else return false;
      return true;
    },
  };

  const settings = (target: NavTarget) => {
    bridge.window.openMain(navRoute(target));
    onClose();
  };
  // The window in front when 附上当前窗口 goes out is the one read, and a program may be gone once agentd is back: such a line waits for ⏎.
  const waiting = error?.reason === 'agentd' && failure?.request && !failure.request.answering && !failure.request.attachWindow ? failure.request : null;
  const linked = useAgentdConnection() === 'connected';
  const wasLinked = useRef(linked);
  useEffect(() => {
    if (linked && !wasLinked.current && error?.reason === 'agentd') {
      if (waiting) say(waiting, failure!.apart);
      else clearError();
    }
    wasLinked.current = linked;
  }, [linked]);
  const down = offline || error?.reason === 'agentd';
  const recovering = useBackendRecovering(down);
  const why = codeText(useRuntimeSnapshot()?.processes.agentd.code);
  const unlinked = down
    ? recovering
      ? { state: 'unlinked' as const, title: t('common:status.backendRecovering'), reason: waiting ? t('quickInput.sendsWhenBack') : t('quickInput.notSentKept') }
      : { state: 'unlinked' as const, title: t('common:status.backendDown'), reason: why ?? t('quickInput.notSentKept'), action: { label: t('features:fix.actions.open_diag'), onClick: () => settings({ page: 'diag', item: 'agentd' }) } }
    : noModel != null && (pilot === null || noModel.pluginOff)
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
      role={pilot ?? role}
      pilot={pilot}
      kind={kind}
      text={text}
      field={field}
      onText={typed}
      menu={menu || unread || undefined}
      notice={missing}
      prefix={prefill}
      voice={voice ? { state: mic.state, keys: mic.keys } : undefined}
      attachment={attachment && <Attached attachment={attachment} typed={text} sending={sending != null} onDrop={onDrop} onSend={(r) => say(r, true)} />}
      blank={blank}
      attach={attachOn}
      onAttach={look && attachment?.kind !== 'window' ? setAttach : undefined}
      unlinked={unlinked}
      error={error}
      sending={sending != null}
      autoFocus={autoFocus}
      onSend={(r) => say(dropSay(r, attachment))}
      onClose={onClose}
      stop={stop}
      onEnd={onEnd && (() => {
        endRound();
        onEnd();
      })}
      onRecheck={() => {
        // As ⏎ would: a box left with nothing to say sends nothing.
        const said = sayText(text, prefill, blank);
        void recheckRuntime().then(() => {
          // An edit, a send, closing or a changed attachment since makes this one stale.
          if (useSend.getState().failure !== failure) return;
          if (failure?.request) say(failure.request, failure.apart);
          // What it was about is gone, and the draft is not it.
          else if (failure?.apart) useSend.setState({ failure: null });
          else if (said) say(dropSay({ text: said, attachWindow: attachOn, ...(failure?.answering !== undefined && { answering: failure.answering }) }, attachment));
        });
      }}
      onOpenChat={() => {
        bridge.window.openMain(navRoute({ page: 'chat' }));
        onClose();
      }}
    />
  );
}
