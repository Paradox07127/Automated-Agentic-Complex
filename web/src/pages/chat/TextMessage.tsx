import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navigate, type NavTarget } from '../../shell/nav';
import { Btn } from '../../ui';
import { ChatLine } from '../../ui/game';
import { TroubleLink } from '../../features/help';
import { MessageText } from '../../features/message';
import { GuideActions, type GuideActionItem } from '../../features/message/GuideActions';
import { useMessageMenu, type MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { turnSource, turnState } from './stream';
import type { TiMem } from './turnTrace';
import styles from './Messages.module.css';

export interface TextMessageProps extends MessageMenuProps {
  mine: boolean;
  at: number;
  text: string;
  roleName: string;
  latest?: boolean;
  /** Turn end state; cancelled, interrupted and failed show at the reply's end. */
  state?: string;
  /** Why a failed turn failed, its next step and the model service's own text, in place of the bare 失败. */
  failure?: { reason: string; detail: string | null; next: { label: string; to: NavTarget } | null; retry?: () => void; trouble?: boolean } | null;
  /** Turn source; anything but typed text is read out with the time. */
  source?: string;
  /** Live reply still coming in. */
  streaming?: boolean;
  /** Its turn is open in 轮次详情. */
  selected?: boolean;
  /** The memories the reply used: its menu opens them. */
  mems?: TiMem[];
  /** The memories it added: 「新增记忆 n 条」 below it. */
  learned?: TiMem[];
  /** Her head picture; without it a grey square. */
  headUrl?: string | undefined;
  /** First of consecutive messages by this speaker: the head and the bubble's turned-out corner. */
  first?: boolean;
  /** Came in while the page was open: plays the cell entrance. */
  fresh?: boolean;
  /** Interactive guide action cards emitted by the character (jump, start tour, open codex, follow-up). */
  guideActions?: readonly GuideActionItem[];
  /** The turn's turn_id, for the right-click menu. */
  turnId?: string | undefined;
  /** Her latest reply while 语音 is on without a voice model: a line under it says so and leads to 功能 › 语音. */
  textOnly?: boolean;
}

/** Who and when, for screen readers; the page shows time only as lines between messages. */
export function Who({ name, at, via }: { name: string; at: number; via?: string | undefined }) {
  return (
    <span className={styles.sr}>
      <span>{name}</span> {`${formatClock(at)}${via ? ` │ ${via}` : ''}`}
    </span>
  );
}

/** User line (his bubble on the right) or her reply (her bubble beside her head on the left), with 「新增记忆 n 条」 below; the memories it used open from its menu. */
export function TextMessage({ mine, at, text, roleName, latest, state, failure, source, streaming, selected, mems, learned = [], guideActions = [], headUrl, first = true, fresh, turnId, textOnly, ...menuProps }: TextMessageProps) {
  const { t } = useTranslation(['chat', 'common', 'domain']);
  const via = source ? turnSource(source) : undefined;
  const ended = (state ? turnState(state) : undefined) ?? (!mine && state === 'completed' && !text.trim() && !guideActions.length ? t('domain:reply.empty') : undefined);
  const { onContextMenu, onKeyDown, menu } = useMessageMenu(text, turnId, menuProps, mine ? [] : mems);
  const row = useRowIn<HTMLDivElement>(!!fresh, mine);
  const [raw, setRaw] = useState(false);
  return (
    <div ref={row} className={styles.msg} data-g="cell" data-kind={mine ? 'me' : 'ai'} data-first={first || undefined} data-latest={latest || undefined} data-sel={selected || undefined} data-new={fresh || undefined}>
      <Who name={mine ? t('message.user') : roleName} at={at} via={via} />
      <ChatLine kind={mine ? 'me' : 'her'} head={mine ? undefined : headUrl} first={first} tabIndex={-1} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
        {(text || streaming) && <MessageText text={text} streaming={streaming} />}
        {!mine && !streaming && guideActions.length > 0 && <GuideActions actions={guideActions} />}
        {ended && (
          <p className={styles.ended}>
            ■ {failure?.reason ?? ended}
            {failure?.next && (
              <Btn size="sm" variant="text" onClick={() => navigate(failure.next!.to)}>
                {failure.next.label}
              </Btn>
            )}
            {failure?.retry && (
              <Btn size="sm" variant="text" onClick={failure.retry}>
                {t('common:actions.retry')}
              </Btn>
            )}
            {failure?.trouble && <TroubleLink entry="model-offline" />}
            {failure?.detail && (
              <Btn size="sm" variant="text" aria-expanded={raw} onClick={() => setRaw(!raw)}>
                {t('common:actions.details')}
              </Btn>
            )}
          </p>
        )}
        {failure?.detail && raw && <p className={`${styles.ended} ${styles.cause}`}>{failure.detail}</p>}
      </ChatLine>
      {!mine && (learned.length > 0 || textOnly) && (
        <span className={styles.foot}>
          {learned.length > 0 && (
            <Btn variant="ghost" size="sm" go onClick={() => navigate({ page: 'memory', view: 'about', sel: learned[0]?.id ?? '' })}>
              {t('memTags.learned', { count: learned.length })}
            </Btn>
          )}
          {textOnly && (
            <Btn variant="ghost" size="sm" go onClick={() => navigate({ page: 'features', item: 'tts' })}>
              {t('stream.textOnly')}
            </Btn>
          )}
        </span>
      )}
      {menu}
    </div>
  );
}
