import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type SayRequest, type SayResult } from '../../../../bridge';
import { failureText } from '../../../../domain/errorText';
import i18next from '../../../../i18n';
import { Btn, ErrBar, IconBtn, TextArea } from '../../../../ui';
import { CloseKey, PowerState, type PowerStateProps } from '../../../../ui/game';
import styles from './QuickInputBox.module.css';
import { MAX_SAY } from './selection';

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
  /** Absent, as while 屏幕识读 is off, 附上当前窗口 does not show. */
  onAttach?: (on: boolean) => void;
  /** What it cannot reach, or what is turned off, before anything is sent, as 未接入 or 已关闭 over the input, which stays usable. */
  unlinked?: Pick<PowerStateProps, 'state' | 'title' | 'reason' | 'action'> | undefined;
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

/** A refusal's sentence: the page's own, else the one for agentd's code and status. plugin_off stays out of codeText,
 *  whose callers tell it apart by the code failureText keeps for an unmapped one. */
const refusalText = (f: SayFailure): string =>
  f.detail ?? (f.code === 'plugin_off' ? i18next.t('surfaces:quickInput.pluginOff') : failureText({ status: f.status ?? 0, code: f.code }).text);

export function QuickInputBox(p: QuickInputBoxProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const tooLongText = t('quickInput.tooLong', { max: MAX_SAY });
  const ta = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const endedAt = useRef(-Infinity);
  const rows = Math.min(4, Math.max(1, p.text.split('\n').length));
  const body = p.prefix && p.text.startsWith(p.prefix) ? p.text.slice(p.prefix.length) : p.text;
  const said = body.trim() !== '' ? p.text.trim() : p.blank;
  // agentd's say_text counts the text without its surrounding whitespace.
  const tooLong = [...p.text.trim()].length > MAX_SAY;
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
    <div className={styles.body} data-row="field">
      <TextArea
        hud
        textareaRef={ta}
        rows={rows}
        value={p.text}
        readOnly={p.sending}
        placeholder={t('quickInput.placeholder')}
        label={t('quickInput.fieldLabel', { name: p.role })}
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
      {p.voice && <IconBtn icon="mic" shape="disc" label={p.voice.live ? t('quickInput.voiceLive') : t('shared.voiceInput')} pressed={p.voice.live} onClick={p.voice.onToggle} />}
      {/* 附上当前窗口 is left out while a window is attached already. */}
      {p.onAttach && !p.attachDisabled && <IconBtn icon="g-window" shape="disc" label={t('quickInput.attachWindow')} pressed={p.attach} onClick={() => p.onAttach?.(!p.attach)} />}
      <span className={styles.end}>
        <Btn variant="secondary" size="sm" tail="close" onClick={p.onClose}>{t('quickInput.end')}</Btn>
      </span>
    </div>
  );
  return (
    <div className={styles.box} role="dialog" aria-label={t('shared.quickInput')} data-err={err ? err.reason : undefined} data-nomem={p.noMemory || undefined} data-region="">
      <div className={styles.head}>
        <span className={styles.deco} aria-hidden="true" />
        <span className={styles.title}>{t('quickInput.title', { name: p.role })}</span>
        <span className={styles.esc}>
          <IconBtn icon="g-chat" size="sm" label={t('quickInput.openChat')} onClick={p.onOpenChat} />
          <CloseKey box={{ width: 22, height: 22 }} label={t('quickInput.close')} onClick={p.onClose} />
        </span>
      </div>
      {p.attachment}
      {p.unlinked ? (
        <PowerState hud mode="block" {...p.unlinked}>
          {field}
        </PowerState>
      ) : (
        field
      )}
      {tooLong && !err && (
        <div className={styles.err} data-theme="dark">
          <ErrBar tone="warning" message={tooLongText} detail={t('quickInput.current', { count: [...p.text.trim()].length })} />
        </div>
      )}
      {err && (
        <div className={styles.err} data-theme="dark">
          {err.reason === 'agentd' && (
            <ErrBar message={t('agentd.notRunning')} detail={err.detail ?? t('quickInput.kept')}
              actions={<Btn variant="ghost" size="sm" onClick={p.onRestartBackend}>{t('common:actions.restartBackgroundService')}</Btn>} />
          )}
          {err.reason === 'kernel' && (
            <ErrBar tone="warning" message={t('agentd.kernelNotReady')} detail={err.detail ?? (err.code ? refusalText(err) : t('quickInput.kept'))}
              actions={<Btn variant="ghost" size="sm" icon="refresh" onClick={p.onRecheck}>{t('quickInput.retrySend')}</Btn>} />
          )}
          {err.reason === 'rejected' && <ErrBar message={t('shared.sendFailed', { reason: err.detail || err.status != null ? refusalText(err) : t('quickInput.notAccepted') })} detail={t('quickInput.kept')} />}
        </div>
      )}
      <div className={styles.footer} data-row="send">
        <IconBtn icon="ghost" size="sm" label={t('quickInput.noMemory')} pressed={p.noMemory} onClick={() => p.onNoMemory(!p.noMemory)} />
        <span className={styles.send}>
          <Btn variant="primary" icon="send" disabled={!said || tooLong} disabledReason={tooLong ? tooLongText : t('quickInput.typeFirst')} loading={p.sending} onClick={send}>
            {t('quickInput.sendMessage')}
          </Btn>
        </span>
      </div>
    </div>
  );
}
