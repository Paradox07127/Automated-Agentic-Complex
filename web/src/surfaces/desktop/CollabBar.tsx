import type { TFunction } from 'i18next';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BarBridge, BarDoing, BarView } from '../../../../protocol/ui-bridge/collaboration.mts';
import type { PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
import { hasSettingsFor } from '../../bridge/platformText';
import { unmasked } from '../../i18n/unmask';
import { Btn } from '../../ui/Btn';
import { IconBtn } from '../../ui/IconBtn';
import { InputCapsule } from './cmd/input/InputCapsule';
import styles from './CollabBar.module.css';

declare global {
  interface Window {
    collaboration: BarBridge;
  }
}

/** How long the bar stays open for more words to her while she acts, once the pointer and the caret have left it. */
const FOLD_MS = 600;
/** How long one stage lasts before the bar says what it waits for, and for how long. */
const WAIT_MS = 5000;
/** The least time between a line a screen reader was told and her next stage. */
const SAY_MS = 2000;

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
  const [opened, setOpened] = useState(false);
  const [over, setOver] = useState(false);
  const [caret, setCaret] = useState(false);
  const [was, setWas] = useState(view);
  if (was !== view) {
    setWas(view);
    if (view.rev !== was.rev || take || was.take) setText(view.text);
    if (view.focus !== was.focus) setOpened(true);
    // The shell empties the field once its words went out; `sending` itself can pass between two draws.
    if (view.rev !== was.rev && !view.text) setOpened(false);
  }
  const field = useRef<HTMLTextAreaElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const small = view.stops && !card && !take && !text && !opened && !caret;
  useEffect(() => {
    if (view.focus) (summary.current ?? field.current)?.focus();
  }, [view.focus]);
  useEffect(() => {
    if (!opened || over || caret) return;
    const fold = setTimeout(() => setOpened(false), FOLD_MS);
    return () => clearTimeout(fold);
  }, [opened, over, caret]);
  useEffect(() => {
    if (take) field.current?.scrollTo(0, field.current.scrollHeight);
  }, [take, text]);
  // While she acts, what she answered stands before the last line, which is her step.
  const cut = view.stops ? view.status.lastIndexOf('\n') : -1;
  const reply = view.tone === 'reply' ? view.status : view.status.slice(0, Math.max(cut, 0));
  const line = view.status.slice(cut + 1);
  // Her stage takes the place of what she did last. The countdown, the hint for a second Esc and a refusal keep the line.
  const step = !line || view.tone === 'progress' || line.startsWith('✓') || line === t('acting') || line === t('yielding') || line === t('sent') ? view.step : null;
  const status = step ? stageText(t, step) : line || (view.ended && t('standbyHint')) || (view.stops && t('acting')) || '';
  const words = step ? <Stage key={`${step.stage} ${step.since}`} step={step} /> : status;
  // The line is as wide as the longest wait from the start, so that the pill keeps its width from stage to stage.
  const room = step ? t('wait_act', { n: '00' }) : undefined;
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
      {card && (
        // Fresh buttons for each card: a press begun on one never decides the next.
        <div key={card.token} id="review" className={styles.above}>
          <div id="summary" ref={summary} className={styles.words} role="alert" tabIndex={0}>{unmasked(card.text)}</div>
          <div className={styles.keys}>
            <Btn id="decline" size="sm" variant="secondary" onClick={() => act('decline', { token: card.token })}>{t('decline')}</Btn>
            <Btn id="approve" size="sm" variant="primary" onClick={() => act('confirm', { token: card.token })}>{t('confirm')}</Btn>
          </div>
        </div>
      )}
      {reply && !card && (
        <div className={styles.said}>
          <div id="reply" className={styles.words} role="status" tabIndex={0}>{unmasked(reply)}</div>
          {view.tone === 'reply' && hasSettingsFor(view.need) && <Btn id="settings" size="sm" variant="primary" onClick={() => act('settings')}>{t('settings')}</Btn>}
        </div>
      )}
      {status && view.tone !== 'reply' && !card && (view.stops || !take) && (
        <div className={styles.doing}>
          {!view.ended && <b className={styles.dot} data-works={view.stops || undefined} aria-hidden="true" />}
          {small ? <button id="status" type="button" className={styles.status} title={status} data-tone={view.tone || undefined} data-room={room} onClick={open}>{words}</button>
            : <span id="status" className={styles.status} title={status} data-tone={view.tone || undefined} data-room={room}>{words}</span>}
          {view.stops && (
            <IconBtn id="interrupt" icon="stop" shape="disc" label={t(view.escapes ? 'escapeTwice' : 'interrupt')} onClick={() => act('stop')} />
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
      {!small && <span className={styles.x}><IconBtn id="end" icon="close" shape="bare" label={t(view.ended ? 'dismiss' : 'stop')} onClick={() => act('end')} /></span>}
      <Told words={view.tone === 'reply' || card ? '' : status} stage={!!step} />
    </section>
  );
}

type Step = NonNullable<BarDoing['step']>;
/** The steps that say what they are on. */
const NAMED = ['click', 'double', 'right', 'key', 'open'] as const;
const OPS = [...NAMED, 'move', 'type', 'drag', 'scroll'] as const;

function stageText(t: TFunction<'appMain', 'collaboration'>, { stage, op, name }: Step): string {
  // The countdown has a sentence of its own: without it, it has not begun or is over.
  if (stage !== 'act') return t(`step_${stage === 'count' ? 'think' : stage}`);
  // `hold` puts the mouse on the control before the countdown; its name is what she will do there.
  const kind = op === 'hold' ? 'move' : OPS.find((k) => k === op), on = NAMED.find((k) => k === kind);
  return !kind ? t('acting') : name && on ? t(`opOn_${on}`, { name }) : t(`op_${kind}`);
}

/** Her stage in words; once it lasts, what it waits for and the seconds since it began. */
function Stage({ step }: { step: Step }) {
  const { t } = useTranslation('appMain', { keyPrefix: 'collaboration' });
  const [now, setNow] = useState(Date.now);
  const { stage, since } = step, passed = now - since;
  const counts = stage !== 'user' && stage !== 'count';
  useEffect(() => {
    if (!counts) return;
    const next = setTimeout(() => setNow(Date.now()), passed < WAIT_MS ? WAIT_MS - passed : 1000 - passed % 1000);
    return () => clearTimeout(next);
  }, [counts, passed]);
  return counts && passed >= WAIT_MS ? t(`wait_${stage === 'look' ? 'think' : stage}`, { n: Math.floor(passed / 1000) }) : stageText(t, step);
}

/** The line for a screen reader: the newest one, without the seconds that pass. Only a stage waits its turn. */
function Told({ words, stage }: { words: string; stage: boolean }) {
  const [told, setTold] = useState('');
  const at = useRef(0);
  useEffect(() => {
    if (words === told) return;
    const next = setTimeout(() => {
      at.current = Date.now();
      setTold(words);
    }, stage ? Math.max(0, at.current + SAY_MS - Date.now()) : 0);
    return () => clearTimeout(next);
  }, [words, told, stage]);
  return <span className={styles.told} role="status">{told}</span>;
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
  }, []);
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
        <Btn id="mic" size="sm" variant="primary" label={label} tip={label} pressed>
          <span id="meter" className={styles.wave} aria-hidden="true">
            {[-4, -3, -2, -1].map((i) => <i key={i} style={{ height: 3 + Math.round((take.levels.at(i) ?? 0) * 15) }} />)}
          </span>
        </Btn>
      ) : <IconBtn id="mic" shape="disc" icon="mic" label={label} pressed={mic === 'press' ? false : mic === 'open'} disabled={mic === 'press' && view.sending} />}
    </span>
  );
}
