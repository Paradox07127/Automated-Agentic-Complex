import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { type SayRequest, type SayResult } from '../../../../bridge';
import { failureText } from '../../../../domain/errorText';
import { Btn, ErrBar, IconBtn, TextArea } from '../../../../ui';
import { PowerState, type PowerStateProps } from '../../../../ui/game';
import styles from './QuickInputBox.module.css';

export type SayFailure = Extract<SayResult, { ok: false }>;

/**
 * 快速输入: 420 wide, 1–4 rows; ⏎ sends, ⇧⏎ breaks the line, esc closes, ⌘J opens
 * 对话; none of the keys is shown. ⏎ while an input method is composing only picks the candidate. A failed send keeps the
 * text and turns the line red. 无痕对话 on draws the bubble's edge dashed.
 * Borrowed parts in the page's appearance: interaction-menu head, toast field;
 * the error bar stays dark in both.
 */
export interface QuickInputBoxProps {
  /** Character name for the head. */
  role: string;
  text: string;
  onText: (t: string) => void;
  /** An instruction prefix: send once the user has entered a request. */
  prefix?: string;
  /** 语音输入: recording now, and the click that starts or ends it; absent while push-to-talk is off. */
  voice?: { live: boolean; onToggle: () => void } | undefined;
  /** What 快速输入 opened with, under the head. */
  attachment?: ReactNode;
  /** What ⏎ sends while nothing is typed; none sends nothing then. */
  blank?: string;
  attach: boolean;
  /** 附上当前窗口 can't be turned on, as when a window is attached already. */
  attachDisabled?: boolean;
  noMemory: boolean;
  /** Absent, 附上当前窗口 does not show. */
  onAttach?: (on: boolean) => void;
  /** 屏幕识读 is off: 附上当前窗口 shows as 已关闭 and a click opens its switch. */
  onLookOff?: () => void;
  /** What it cannot reach before anything is sent, as 未接入 over the input, which stays usable. */
  unlinked?: Pick<PowerStateProps, 'title' | 'reason' | 'action'> | undefined;
  onNoMemory: (on: boolean) => void;
  error: SayFailure | null;
  sending: boolean;
  autoFocus?: boolean;
  onSend: (r: SayRequest) => void;
  onClose: () => void;
  onRestartBackend: () => void;
  onRecheck: () => void;
  onOpenChat: () => void;
}

/** A keydown this soon after `compositionend` is the one that committed the candidate (WebKit fires it after the end). */
const COMMIT_SLOP_MS = 50;

/** agentd's `/say` limit (say_text), counted without the surrounding whitespace. */
const MAX_TEXT = 2000;
const TOO_LONG = `最多 ${MAX_TEXT} 字，长文请在对话页发送`;

/** A refusal's sentence: the page's own, else the one for agentd's code and status. plugin_off stays out of codeText,
 *  whose callers tell it apart by the code failureText keeps for an unmapped one. */
const refusalText = (f: SayFailure): string =>
  f.detail ?? (f.code === 'plugin_off' ? '所需功能已关闭，请在设置中开启后重试' : failureText({ status: f.status ?? 0, code: f.code }).text);

export function QuickInputBox(p: QuickInputBoxProps) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const endedAt = useRef(-Infinity);
  const rows = Math.min(4, Math.max(1, p.text.split('\n').length));
  const body = p.prefix && p.text.startsWith(p.prefix) ? p.text.slice(p.prefix.length) : p.text;
  const said = body.trim() !== '' ? p.text.trim() : p.blank;
  const tooLong = [...p.text.trim()].length > MAX_TEXT;
  const send = () => {
    if (said && !tooLong && !p.sending) p.onSend({ text: said, attachWindow: p.attach, noMemory: p.noMemory });
  };

  useEffect(() => {
    const el = ta.current;
    if (!p.autoFocus || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [p.autoFocus, p.prefix]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || composing.current || e.timeStamp - endedAt.current < COMMIT_SLOP_MS) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      p.onClose();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      p.onOpenChat();
    }
  };

  const err = p.error;
  const field = (
    <div className={styles.body}>
      <TextArea
        hud
        textareaRef={ta}
        rows={rows}
        value={p.text}
        readOnly={p.sending}
        placeholder="帮我查这个报错"
        label={`对 ${p.role} 说的话`}
        onChange={p.onText}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(e) => {
          composing.current = false;
          endedAt.current = e.timeStamp;
        }}
        onKeyDown={onKey}
      />
    </div>
  );
  return (
    <div className={styles.box} role="dialog" aria-label="快速输入" data-err={err ? err.reason : undefined} data-nomem={p.noMemory || undefined} data-region="">
      <div className={styles.head}>
        <span className={styles.deco} aria-hidden="true" />
        <span className={styles.title}>{`对 ${p.role} 说`}</span>
        <span className={styles.esc}>
          <IconBtn icon="g-chat" size="sm" label="打开对话页" onClick={p.onOpenChat} />
          <IconBtn icon="close" size="sm" label="关闭快速输入" onClick={p.onClose} />
        </span>
      </div>
      {p.attachment}
      {p.unlinked ? (
        <PowerState hud state="unlinked" mode="block" {...p.unlinked}>
          {field}
        </PowerState>
      ) : (
        field
      )}
      {tooLong && !err && (
        <div className={styles.err} data-theme="dark">
          <ErrBar tone="warning" message={TOO_LONG} detail={`当前 ${[...p.text.trim()].length} 字`} />
        </div>
      )}
      {err && (
        <div className={styles.err} data-theme="dark">
          {err.reason === 'agentd' && (
            <ErrBar message="后台服务未运行" detail="已保留输入内容"
              actions={<Btn variant="ghost" size="sm" onClick={p.onRestartBackend}>重启后台服务</Btn>} />
          )}
          {err.reason === 'kernel' && (
            <ErrBar tone="warning" message="执行内核未就绪" detail={err.detail ?? (err.code ? refusalText(err) : '已保留输入内容')}
              actions={<Btn variant="ghost" size="sm" icon="refresh" onClick={p.onRecheck}>重试发送</Btn>} />
          )}
          {err.reason === 'rejected' && <ErrBar message={`发送失败：${err.detail || err.status != null ? refusalText(err) : '后台服务未接收该消息'}`} detail="已保留输入内容" />}
        </div>
      )}
      <div className={styles.footer} data-row="send">
        {/* 附上当前窗口 is left out while a window is attached already. */}
        {p.onAttach && !p.attachDisabled && <IconBtn icon="g-window" size="sm" label="附上当前窗口" pressed={p.attach} onClick={() => p.onAttach?.(!p.attach)} />}
        {p.onLookOff && <IconBtn icon="g-window" size="sm" label="附上当前窗口（已关闭，点击前往设置开启屏幕识读）" onClick={p.onLookOff} />}
        <IconBtn icon="ghost" size="sm" label="无痕对话" pressed={p.noMemory} onClick={() => p.onNoMemory(!p.noMemory)} />
        {p.voice && <IconBtn icon="mic" size="sm" label={p.voice.live ? '录音中，点击发送' : '语音输入'} pressed={p.voice.live} onClick={p.voice.onToggle} />}
        <span className={styles.send}>
          <Btn variant="primary" icon="send" disabled={!said || tooLong} disabledReason={tooLong ? TOO_LONG : '请输入消息后再发送'} loading={p.sending} onClick={send}>
            发送消息
          </Btn>
        </span>
      </div>
    </div>
  );
}
