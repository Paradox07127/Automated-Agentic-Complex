import { useEffect, type HTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { type SayRequest, type SayResult } from '../../../../bridge';
import { explain } from '../../../../domain/errorText';
import i18next from '../../../../i18n';
import type { MicState } from '../../../../shell/dictation';
import { Btn, ErrBar, IconBtn } from '../../../../ui';
import { PowerState, type PowerStateProps } from '../../../../ui/game';
import { MAX_MESSAGE } from '../../../../../../protocol/ui-bridge/desktop.mts';
import { InputCapsule } from './InputCapsule';
import styles from './QuickInputBox.module.css';

export type SayFailure = Extract<SayResult, { ok: false }>;

/** 快速输入's field: ⏎ sends, ⇧⏎ breaks the line, esc closes, ⌘J opens 对话. ⏎ while an input method is composing only picks the candidate. */
interface QuickInputBoxProps {
  /** Who gets the words, in the field's name. */
  role: string;
  /** The program that answers in her place, which the placeholder names. */
  pilot: string | null;
  /** capsule: nothing said yet; row: the talk window's input row. */
  kind: 'capsule' | 'row';
  text: string;
  field: RefObject<HTMLTextAreaElement | null>;
  onText: (t: string) => void;
  /** An instruction prefix: send once the user has entered a request. */
  prefix?: string;
  /** 语音输入 (useDictation); absent while push-to-talk is off. */
  voice?: { state: MicState; keys: HTMLAttributes<HTMLElement> } | undefined;
  /** What 快速输入 opened with, under the head. */
  attachment?: ReactNode;
  /** The 「/」 list over the input, and its keys: `onKey` takes ↑ ↓ ⏎ esc while it shows and says whether it used the key. */
  menu?: { node: ReactNode; onKey: (key: string) => boolean } | undefined;
  /** What an action picked from the 「/」 list lacks, under the input. */
  notice?: string | null;
  /** What ⏎ sends while nothing is typed; none sends nothing then. */
  blank?: string;
  attach: boolean;
  /** Absent, as while 屏幕识读 is off or a window is attached already, 附上当前窗口 does not show. */
  onAttach?: ((on: boolean) => void) | undefined;
  /** What it cannot reach, or what is turned off, before anything is sent, as 未接入 or 已关闭 over the input, which stays usable. */
  unlinked?: Pick<PowerStateProps, 'state' | 'title' | 'reason' | 'action'> | undefined;
  error: SayFailure | null;
  sending: boolean;
  autoFocus?: boolean;
  onSend: (r: SayRequest) => void;
  onClose: () => void;
  /** 停止, before 结束: its going moves the field's edge, and 结束 stays under the pointer. */
  stop?: ReactNode;
  /** 结束 in the talk window's input row: the talk ends, and the next open is the capsule. */
  onEnd?: () => void;
  onRecheck: () => void;
  onOpenChat: () => void;
}

/** A refusal's sentence: the page's own, else the one for agentd's code and status. plugin_off stays out of codeText,
 *  whose callers tell it apart by the code explain keeps for an unmapped one. */
const refusalText = (f: SayFailure): string =>
  f.detail ?? (f.code === 'plugin_off' ? i18next.t('surfaces:quickInput.pluginOff') : explain({ status: f.status ?? 0, code: f.code }).text);

/** What ⏎ sends for `text`: the text once something follows the instruction `prefix`, else `blank`; nothing while that is
 *  empty or longer than agentd takes (its say_text counts the text without its surrounding whitespace). */
export function sayText(text: string, prefix: string | undefined, blank: string | undefined): string | undefined {
  const body = prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
  if ([...text.trim()].length > MAX_MESSAGE) return undefined;
  return body.trim() !== '' ? text.trim() : blank;
}

export function QuickInputBox(p: QuickInputBoxProps) {
  const { t } = useTranslation(['surfaces', 'chat', 'common', 'plugins', 'shell']);
  const onAttach = p.onAttach;
  const said = sayText(p.text, p.prefix, p.blank);
  const tooLong = [...p.text.trim()].length > MAX_MESSAGE;
  const send = () => {
    if (said && !p.sending) p.onSend({ text: said, attachWindow: p.attach });
  };
  // ↩ does what ⏎ does: while the 「/」 list shows, it runs the picked action.
  const press = () => {
    if (!p.menu?.onKey('Enter')) send();
  };

  useEffect(() => {
    const el = p.field.current;
    if (!p.autoFocus || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [p.autoFocus, p.prefix]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (p.menu && !e.shiftKey && p.menu.onKey(e.key)) {
      e.preventDefault();
      return;
    }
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
  const inRow = p.kind === 'row';
  const mic = p.voice && (
    <span className={styles.mic} {...p.voice.keys}>
      <IconBtn icon="mic" shape="disc" pressed={p.voice.state != null}
        label={p.voice.state ? t(p.voice.state === 'held' ? 'dock.talkHoldDraft' : 'dock.talkTapDraft') : t('shared.voiceInput')} />
    </span>
  );
  return (
    <div className={styles.box} role="dialog" aria-label={t('shared.quickInput')} data-kind={p.kind} data-region="">
      {p.attachment}
      {p.menu && <div className={styles.menu}>{p.menu.node}</div>}
      <div className={styles.row}>
        <PowerState hud mode="block" {...(p.unlinked ?? { state: null, title: '', reason: '' })}>
          <InputCapsule
            size={inRow ? 'sm' : 'lg'}
            textareaRef={p.field}
            value={p.text}
            readOnly={p.sending}
            placeholder={p.pilot !== null ? t('chat:pilot.driving', { name: p.pilot }) : inRow ? t('quickInput.replyPlaceholder') : t('quickInput.placeholder')}
            label={t('quickInput.fieldLabel', { name: p.role })}
            failed={err != null}
            onChange={p.onText}
            onKeyDown={onKey}
            lead={!inRow && mic}
            keys={
              inRow && !p.voice?.state && !p.attach ? null : (
                <>
                  {inRow && mic}
                  {onAttach && <IconBtn icon="g-window" shape="disc" label={t('quickInput.attachWindow')} pressed={p.attach} onClick={() => onAttach(!p.attach)} />}
                </>
              )
            }
            send={inRow || !said ? undefined : { label: t('quickInput.sendMessage'), disabled: p.sending, onSend: press }}
            close={inRow ? undefined : { label: t('common:actions.close'), onClose: p.onClose }}
          />
        </PowerState>
        {p.stop}
        {inRow && (
          <Btn size="sm" variant="secondary" tail="close" onClick={p.onEnd}>
            {t('quickInput.end')}
          </Btn>
        )}
      </div>
      {p.notice && !err && (
        <div className={styles.err} data-theme="dark">
          <ErrBar tone="warning" message={p.notice} />
        </div>
      )}
      {tooLong && !err && (
        <div className={styles.err} data-theme="dark">
          <ErrBar tone="warning" message={t('chat:composer.tooLong', { max: MAX_MESSAGE })} detail={t('quickInput.current', { count: [...p.text.trim()].length })} />
        </div>
      )}
      {err?.reason === 'kernel' && !p.unlinked && (
        <div className={styles.err} data-theme="dark">
          <ErrBar tone="warning" message={t('agentd.kernelNotReady')} detail={err.detail ?? (err.code ? refusalText(err) : t('quickInput.kept'))}
            actions={<Btn variant="secondary" size="sm" icon="refresh" onClick={p.onRecheck}>{t('quickInput.retrySend')}</Btn>} />
        </div>
      )}
      {err?.reason === 'rejected' && (
        <div className={styles.err} data-theme="dark">
          <ErrBar message={t('shared.sendFailed', { reason: err.detail || err.status != null ? refusalText(err) : t('shell:desktop.notAccepted') })} detail={t('quickInput.kept')} />
        </div>
      )}
    </div>
  );
}
