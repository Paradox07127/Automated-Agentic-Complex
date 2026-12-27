import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BarBridge, BarView } from '../../../../protocol/ui-bridge/collaboration.mts';
import type { PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
import { unmasked } from '../../i18n/unmask';
import { Btn } from '../../ui/Btn';
import { IconBtn } from '../../ui/IconBtn';
import { TextArea } from '../../ui/TextArea';
import { CloseKey } from '../../ui/game/CloseKey';
import { InputCapsule } from './cmd/input/InputCapsule';
import styles from './CollabBar.module.css';

declare global {
  interface Window {
    collaboration: BarBridge;
  }
}

/** agentd's longest corrected text, in UTF-8 bytes. */
const MAX_PROPOSAL = 4096;

/** How long the bar stays open for more words to her while she acts, once the pointer and the caret have left it. */
const FOLD_MS = 600;

/** `stack.html#/collab`, the collaboration bar: a card with one row at rest, more above it when there is something to say or ask, and
 *  a small pill while she acts. The shell keeps its state; the page tells it the height it takes and where it takes the pointer. */
export function CollabBar() {
  const [view, setView] = useState<BarView | null>(null);
  const main = useRef<HTMLElement>(null);
  useEffect(() => window.collaboration.onView(setView), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.repeat) window.collaboration.act('escape');
    };
    // A selection dragged out of the card, or a held microphone, keeps the pointer until the button is up.
    const down = () => window.collaboration.act('hold', { on: true }), up = () => window.collaboration.act('hold', { on: false });
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', down);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    window.addEventListener('blur', up);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      window.removeEventListener('blur', up);
    };
  }, []);
  const shown = view !== null;
  useLayoutEffect(() => {
    if (!shown) return;
    const bar = main.current!, card = bar.firstElementChild!;
    const tell = () => window.collaboration.act('size', { height: bar.offsetHeight, solid: [...bar.querySelectorAll('[data-solid]')].map((e) => {
      const { x, y, width, height } = e.getBoundingClientRect();
      return { x, y, width, height };
    }) });
    const sized = new ResizeObserver(tell);
    sized.observe(bar);
    sized.observe(card);
    // The rects are in the window, which the shell makes as high as the page a moment later.
    window.addEventListener('resize', tell);
    return () => {
      sized.disconnect();
      window.removeEventListener('resize', tell);
    };
  }, [shown]);
  return (
    <main ref={main} className={styles.bar} data-surface-root="collab" data-theme="light">
      {view && <Card view={view} />}
    </main>
  );
}

function Card({ view }: { view: BarView }) {
  const { t } = useTranslation('appMain', { keyPrefix: 'collaboration' });
  const { act } = window.collaboration;
  const { card, take } = view;
  const [text, setText] = useState(view.text);
  const [proposal, setProposal] = useState('');
  const [composing, setComposing] = useState(false);
  const [opened, setOpened] = useState(false);
  const [over, setOver] = useState(false);
  const [caret, setCaret] = useState(false);
  const [was, setWas] = useState(view);
  if (was !== view) {
    setWas(view);
    if (view.rev !== was.rev || take || was.take) setText(view.text);
    if (card?.token !== was.card?.token) setProposal(card?.proposal ?? '');
    if (view.focus !== was.focus) setOpened(true);
    // The shell empties the field once its words went out; `sending` itself can pass between two draws.
    if (view.rev !== was.rev && !view.text) setOpened(false);
  }
  const field = useRef<HTMLTextAreaElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const original = useRef<HTMLTextAreaElement>(null);
  const small = view.stops && !card && !take && !text && !opened && !caret;
  useEffect(() => {
    if (view.focus) (summary.current ?? original.current ?? field.current)?.focus();
  }, [view.focus]);
  useEffect(() => {
    if (!opened || over || caret) return;
    const fold = setTimeout(() => setOpened(false), FOLD_MS);
    return () => clearTimeout(fold);
  }, [opened, over, caret]);
  useEffect(() => {
    if (take) field.current?.scrollTo(0, field.current.scrollHeight);
  }, [take, text]);
  const invalid = card?.proposal !== undefined && (composing || !proposal || new TextEncoder().encode(proposal).length > MAX_PROPOSAL);
  // While she acts, what she answered stands before the last line, which is her step.
  const cut = view.stops ? view.status.lastIndexOf('\n') : -1;
  const reply = view.tone === 'reply' ? view.status : view.status.slice(0, Math.max(cut, 0));
  const status = invalid ? t('invalidText') : view.status.slice(cut + 1) || (view.ended && t('standbyHint')) || (view.stops && t('acting')) || '';
  // How the session rests when her pictures have stopped; while they are only about to come the bar is ready.
  const rests = !view.receiving && view.dot !== t('onDisplay') && view.dot !== t('onWindow') ? view.dot : '';
  const hint = take ? view.status : rests || (view.mic === 'open' ? t('listening') : view.mic === 'waits' ? t('micWaits') : view.mic === 'muted' ? t('micMuted') : t('prompt'));
  const open = () => {
    setOpened(true);
    requestAnimationFrame(() => field.current?.focus());
  };
  return (
    <section className={styles.card} data-solid="" data-pill={small ? 'works' : view.ended ? 'ended' : undefined} title={view.ended ? undefined : view.dot}
      onPointerEnter={() => setOver(true)} onPointerLeave={() => setOver(false)}>
      {card?.kind === 'manual' && (
        <div id="manual" className={styles.above}>
          <TextArea id="original" ref={original} label={t('manual')} readOnly rows={3} value={card.text} />
          <div className={styles.keys}>
            <Btn id="dismiss" size="sm" variant="secondary" onClick={() => act('dismiss')}>{t('dismiss')}</Btn>
            <Btn id="copy" size="sm" variant="primary" onClick={() => act('copy')}>{t('copy')}</Btn>
          </div>
        </div>
      )}
      {card?.kind === 'review' && (
        <div id="review" className={styles.above}>
          <div id="summary" ref={summary} className={styles.words} role="alert" tabIndex={0}>{unmasked(card.text)}</div>
          {card.proposal !== undefined && (
            <TextArea id="proposal" label={t('correct')} rows={1} value={proposal} onChange={setProposal} maxLength={4000}
              onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
          )}
          <div className={styles.keys}>
            {invalid && <span id="status" className={styles.status} role="status">{status}</span>}
            <Btn id="decline" size="sm" variant="secondary" onClick={() => act('decline')}>{t('decline')}</Btn>
            <Btn id="approve" size="sm" variant="primary" disabled={invalid} onClick={() => act('confirm', { text: proposal })}>{t('confirm')}</Btn>
          </div>
        </div>
      )}
      {reply && !card && <div id="reply" className={styles.words} role="status" tabIndex={0}>{unmasked(reply)}</div>}
      {status && view.tone !== 'reply' && !card && (view.stops || !take) && (
        <div className={styles.doing}>
          {!view.ended && <b className={styles.dot} data-works={view.stops || undefined} aria-hidden="true" />}
          {small ? <button id="status" type="button" className={styles.status} role="status" title={status} data-tone={view.tone || undefined} onClick={open}>{status}</button>
            : <span id="status" className={styles.status} role="status" title={status} data-tone={view.tone || undefined}>{status}</span>}
          {view.stops && (
            <button id="interrupt" type="button" className={styles.stop} aria-label={t('interrupt')} title={view.escapes ? t('escapeTwice') : t('interrupt')}
              onClick={() => act('stop')}><i /></button>
          )}
          {view.ended && <Btn id="restart" size="sm" variant="primary" loading={view.ended === 'starting'} onClick={() => act('restart')}>{t('restart')}</Btn>}
        </div>
      )}
      {!card && !view.ended && !small && (
        <div className={styles.field} onPointerDown={() => act('touch')}
          onFocus={(e) => {
            const typing = (e.target as Element) === field.current;
            if (typing) setCaret(true);
            act(typing ? 'enter' : 'touch');
          }}
          onBlur={(e) => {
            if ((e.target as Element) !== field.current) return;
            // Else a later click anywhere in the bar puts the cursor back here.
            field.current.blur();
            setCaret(false);
            act('leave');
          }}>
          <InputCapsule
            id="request" size="row" textareaRef={field} label={t('prompt')} placeholder={hint} maxLength={2000} value={text} readOnly={!!take || view.sending}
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
            lead={view.mic !== 'none' && <Mic view={view} connects={!view.receiving && rests !== t('dormant')} />}
            keys={(view.heard || take) && !view.sending && (
              <span className={styles.cancel}><Btn id="cancel" size="sm" dense variant="text" onClick={() => act('undo')}>{t(take ? 'cancelVoice' : 'undoVoice')}</Btn></span>
            )}
            send={view.sending || (!take && text.trim()) ? { id: 'send', label: t(view.sending ? 'sending' : 'send'), disabled: view.sending, onSend: () => act('send') } : undefined}
          />
        </div>
      )}
      {!small && <span id="end" className={styles.x} data-solid=""><CloseKey box={{ width: 22, height: 22 }} label={t(view.ended ? 'dismiss' : 'stop')} onClick={() => act('end')} /></span>}
    </section>
  );
}

/** Pressed, it is held or tapped to speak; while she keeps listening, a click turns the microphone off or on. */
function Mic({ view, connects }: { view: BarView; connects: boolean }) {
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
  const label = t(mic === 'muted' ? 'micUnmute' : mic !== 'press' ? 'micMute' : opening ? 'opening' : take ? 'finish' : 'mic');
  return (
    <span
      className={styles.mic}
      data-mic={mic}
      data-opening={opening || undefined}
      data-connects={connects || undefined}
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
      {take && !opening ? (
        <button id="mic" type="button" className={styles.talk} aria-label={label} title={label} aria-pressed="true">
          <span id="meter" className={styles.wave} aria-hidden="true">
            {[-4, -3, -2, -1].map((i) => <i key={i} style={{ height: 3 + Math.round((take.levels.at(i) ?? 0) * 15) }} />)}
          </span>
        </button>
      ) : <IconBtn id="mic" shape="disc" icon="mic" label={label} pressed={mic === 'press' ? false : mic === 'open'} disabled={mic === 'press' && view.sending} />}
    </span>
  );
}
