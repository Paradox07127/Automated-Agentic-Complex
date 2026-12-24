import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BarBridge, BarView } from '../../../../protocol/ui-bridge/collaboration.mts';
import type { PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
import { unmasked } from '../../i18n/unmask';
import { Btn } from '../../ui/Btn';
import { Icon } from '../../ui/Icon';
import { IconBtn } from '../../ui/IconBtn';
import { Kbd } from '../../ui/Kbd';
import { TextArea } from '../../ui/TextArea';
import { InputCapsule } from './cmd/input/InputCapsule';
import styles from './CollabBar.module.css';

declare global {
  interface Window {
    collaboration: BarBridge;
  }
}

/** agentd's longest corrected text, in UTF-8 bytes. */
const MAX_PROPOSAL = 4096;

/** `stack.html#/collab`, the collaboration bar: one row at rest, a card or her reply above it. The shell keeps its state and gives
 *  its window the height it takes. */
export function CollabBar() {
  const [view, setView] = useState<BarView | null>(null);
  const main = useRef<HTMLElement>(null);
  useEffect(() => window.collaboration.onView(setView), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.repeat) window.collaboration.act('escape');
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  const shown = view !== null;
  useLayoutEffect(() => {
    if (!shown) return;
    const sized = new ResizeObserver(() => window.collaboration.act('size', { height: main.current!.offsetHeight }));
    sized.observe(main.current!);
    return () => sized.disconnect();
  }, [shown]);
  return (
    <main ref={main} className={styles.bar} data-surface-root="collab" data-theme="dark">
      {view && <Rows view={view} />}
    </main>
  );
}

function Rows({ view }: { view: BarView }) {
  const { t } = useTranslation('appMain', { keyPrefix: 'collaboration' });
  const { act } = window.collaboration;
  const { card, take } = view;
  const [text, setText] = useState(view.text);
  const [proposal, setProposal] = useState('');
  const [composing, setComposing] = useState(false);
  const [was, setWas] = useState(view);
  if (was !== view) {
    setWas(view);
    if (view.rev !== was.rev || take || was.take) setText(view.text);
    if (card?.token !== was.card?.token) setProposal(card?.proposal ?? '');
  }
  const field = useRef<HTMLTextAreaElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const original = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (view.focus) (summary.current ?? original.current ?? field.current)?.focus();
  }, [view.focus]);
  useEffect(() => {
    if (take) field.current?.scrollTo(0, field.current.scrollHeight);
  }, [take, text]);
  const invalid = card?.proposal !== undefined && (composing || !proposal || new TextEncoder().encode(proposal).length > MAX_PROPOSAL);
  const status = invalid ? t('invalidText') : view.status || (view.ended && t('standbyHint'))
    || (view.mic === 'open' ? t('listening') : view.mic === 'waits' ? t('micWaits') : view.mic === 'muted' ? t('micMuted') : '');
  const waiting = !!view.ended || !view.receiving;
  return (
    <>
      {card?.kind === 'manual' && (
        <div id="manual" className={styles.above}>
          <TextArea id="original" ref={original} label={t('manual')} readOnly rows={3} value={card.text} />
          <Btn id="dismiss" size="sm" variant="secondary" onClick={() => act('dismiss')}>{t('dismiss')}</Btn>
          <Btn id="copy" size="sm" variant="primary" onClick={() => act('copy')}>{t('copy')}</Btn>
        </div>
      )}
      {card?.kind === 'review' && (
        <div id="review" className={styles.above} data-corrects={card.proposal !== undefined || undefined}>
          <div id="summary" ref={summary} className={styles.words} role="alert" tabIndex={0}>{unmasked(card.text)}</div>
          {card.proposal !== undefined && (
            <TextArea id="proposal" label={t('correct')} rows={1} value={proposal} onChange={setProposal} maxLength={4000}
              onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
          )}
          <Btn id="decline" size="sm" variant="secondary" onClick={() => act('decline')}>{t('decline')}</Btn>
          <Btn id="approve" size="sm" variant="primary" disabled={invalid} onClick={() => act('confirm', { text: proposal })}>{t('confirm')}</Btn>
        </div>
      )}
      {view.tone === 'reply' && <div id="reply" className={`${styles.words} ${styles.reply}`} role="status" tabIndex={0}>{unmasked(view.status)}</div>}
      <div className={styles.row}>
        <b className={styles.dot} role="img" aria-label={view.dot} title={view.dot} data-wait={waiting || undefined} />
        {view.tone !== 'reply' && status && (
          <span id="status" className={styles.status} role="status" title={status} data-tone={view.tone || undefined}
            data-wide={!!card || !!view.ended || undefined} data-hidden={!!take || (view.stops && !!text) || undefined}>{status}</span>
        )}
        {take && <Meter since={take.since} levels={take.levels} />}
        {!card && !view.ended && (
          <div className={styles.field} onPointerDown={() => act('touch')}
            onFocus={(e) => act((e.target as Element) === field.current ? 'enter' : 'touch')}
            onBlur={(e) => {
              if ((e.target as Element) !== field.current) return;
              // Else a later click anywhere in the bar puts the cursor back here.
              field.current.blur();
              act('leave');
            }}>
            <InputCapsule
              id="request" size="sm" textareaRef={field} label={t('prompt')} placeholder={t('prompt')} maxLength={2000} value={text} readOnly={!!take || view.sending}
              onChange={(next) => {
                setText(next);
                act('edit', { text: next });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') return;
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return act('touch');
                e.preventDefault();
                act('send');
              }}
              keys={(view.sending || (!take && text.trim())) && (
                <button id="send" type="button" className={styles.send} aria-label={t(view.sending ? 'sending' : 'send')} title={t(view.sending ? 'sending' : 'send')}
                  disabled={view.sending} onClick={() => act('send')}><Icon name="send" size={14} /></button>
              )}
            />
          </div>
        )}
        {!card && !view.ended && view.mic !== 'none' && <Mic view={view} />}
        {(view.heard || take) && !view.sending && !card && (
          <Btn id="cancel" size="sm" dense variant="text" onClick={() => act('undo')}>{t(take ? 'cancelVoice' : 'undoVoice')}</Btn>
        )}
        {view.stops && <Btn id="interrupt" size="sm" variant="ghost" tip={view.escapes ? t('escapeTwice') : undefined} onClick={() => act('stop')}>{t('interrupt')}</Btn>}
        {view.stops && view.escapes && !take && <span className={styles.key} title={t('escapeTwice')}><Kbd>Esc</Kbd></span>}
        {view.ended && <Btn id="restart" size="sm" variant="primary" loading={view.ended === 'starting'} onClick={() => act('restart')}>{t('restart')}</Btn>}
        <IconBtn id="end" shape="disc" icon={view.ended ? 'close' : 'stop'} label={t(view.ended ? 'dismiss' : 'stop')} onClick={() => act('end')} />
      </div>
      {view.sendsIn !== null && <i key={view.counts} id="countdown" className={styles.countdown} data-timer="" style={{ animationDuration: `${view.sendsIn}ms` }} aria-hidden="true" />}
    </>
  );
}

/** Pressed, it is held or tapped to speak; while she keeps listening, a click turns the microphone off or on. */
function Mic({ view }: { view: BarView }) {
  const { t } = useTranslation('appMain', { keyPrefix: 'collaboration' });
  const { act } = window.collaboration;
  const down = useRef(false);
  const tell = (press: PressPhase) => {
    if (down.current === (press === 'down')) return;
    down.current = press === 'down';
    act('mic', { press });
  };
  useEffect(() => {
    const up = () => tell('up');
    document.addEventListener('pointerup', up);
    return () => document.removeEventListener('pointerup', up);
  });
  const { mic, take } = view, opening = !!take && take.since === null;
  const label = mic === 'muted' ? 'micUnmute' : mic !== 'press' ? 'micMute' : opening ? 'opening' : take ? 'finish' : 'mic';
  return (
    <span
      className={styles.mic}
      data-mic={mic}
      data-opening={opening || undefined}
      title={mic === 'press' && !take ? t('micHint') : undefined}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        // The field keeps the keyboard.
        e.preventDefault();
        tell('down');
      }}
      onPointerCancel={() => tell('end')}
      onClick={(e) => {
        // A pointer's click was told at its press; a key's has none.
        if (e.detail) return;
        tell('down');
        tell('up');
      }}
    >
      <IconBtn id="mic" shape="disc" icon="mic" label={t(label)} pressed={mic === 'press' ? !!take && !opening : mic === 'open'} disabled={mic === 'press' && view.sending} />
    </span>
  );
}

function Meter({ since, levels }: { since: number | null; levels: number[] }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(tick);
  }, []);
  const seconds = since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span id="meter" className={styles.meter}>
      <span className={styles.wave} aria-hidden="true">
        {Array.from({ length: 12 }, (_, i) => <i key={i} style={{ height: 2 + Math.round((levels[i - 12 + levels.length] ?? 0) * 18) }} />)}
      </span>
      <time>{[Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')}</time>
    </span>
  );
}
