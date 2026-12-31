import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Emote } from '../../../../protocol/ui-bridge/desktop.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navigate } from '../../shell/nav';
import { Btn } from '../../ui';
import { frameUrl, pictureUrl, useUserAvatar } from '../../data/userAvatar';
import { Bubble, UserHead } from '../../ui/game';
import { MessageText } from '../../features/message';
import type { WireGuideAction, WireTurn } from '../../domain/wire/context';
import { GuideActions } from '../../features/message/GuideActions';
import { EmoteFace } from './Emotes';
import { useMessageMenu, type MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { ReplyFiles } from './ReplyFiles';
import { ReplyFailure, type ReplyFailureProps } from './ReplyFailure';
import { turnSource, turnState } from './stream';
import type { Stickers } from './useChatData';
import type { TiMem } from './useTurnData';
import styles from './Messages.module.css';

/** Where a quoted line sits in the stream; `turn_id` is her reply's turn, absent on the user's line. */
export interface QuoteFrom {
  kind: 'me' | 'ai';
  at: number;
  turn_id?: string;
}

export interface TextMessageProps extends Omit<MessageMenuProps, 'onQuote'> {
  mine: boolean;
  at: number;
  text: string;
  roleName: string;
  /** Turn end state; cancelled, interrupted and failed show at the reply's end. */
  state?: string;
  /** Why a failed turn failed and what to do, in place of the bare 失败. */
  failure?: ReplyFailureProps | null;
  /** Turn source; anything but typed text is read out with the time. */
  source?: string;
  streaming?: boolean;
  /** Its turn is open in 轮次详情. */
  selected?: boolean;
  /** The memories the reply used: its menu opens them. */
  mems?: readonly TiMem[];
  /** The memories it added: 「新增记忆 n 条」 below it. */
  learned?: readonly TiMem[];
  /** What its run wrote, listed under it, and its topic. */
  files?: WireTurn['files'];
  conv?: string;
  /** Her head picture; without it a grey square. */
  headUrl?: string;
  /** First of consecutive messages by this speaker: the head and the bubble's turned-out corner. */
  first?: boolean;
  /** Came in while the page was open: plays the cell entrance. */
  fresh?: boolean;
  guideActions?: readonly WireGuideAction[];
  /** The sticker she sent with it. */
  sticker?: Stickers[string];
  /** The emote the user sent, whose meaning text is. */
  emote?: Emote;
  turnId?: string;
  /** Her latest reply while 语音 is on without a voice model: a line under it says so and leads to 功能 › 语音. */
  textOnly?: boolean;
  onQuote?: (text: string, from: QuoteFrom) => void;
}

/** Who and when, for screen readers; the page shows time only as lines between messages. */
export function Who({ name, at, via }: { name: string; at: number; via?: string }) {
  return (
    <span className={styles.sr}>
      <span>{name}</span> {`${formatClock(at)}${via ? ` │ ${via}` : ''}`}
    </span>
  );
}

// `failure` is made anew each render: two that read the same are the same, their `retry` functions too.
const failureKey = (p: TextMessageProps) => JSON.stringify(p.failure, (_, v: unknown) => typeof v === 'function' || v);
const sameRow = (a: TextMessageProps, b: TextMessageProps) => {
  const keys = Object.keys(b) as Array<keyof TextMessageProps>;
  return Object.keys(a).length === keys.length && keys.every((k) => a[k] === b[k] || (k === 'failure' && failureKey(a) === failureKey(b)));
};

function MyHead() {
  const { picture, own, frame } = useUserAvatar();
  return <UserHead src={picture ? pictureUrl(picture) : undefined} soft={!own} frame={frame ? frameUrl(frame) : undefined} />;
}

/** User line (his bubble on the right) or her reply (her bubble beside her head on the left), with 「新增记忆 n 条」 below; the memories it used open from its menu. */
export const TextMessage = memo(function TextMessage({ mine, at, text, roleName, state, failure, source, streaming, selected, mems, learned = [], files, conv, guideActions = [], sticker, emote, headUrl, first = true, fresh, turnId, textOnly, onQuote, onOpenTrace }: TextMessageProps) {
  const { t } = useTranslation(['chat', 'common', 'domain']);
  const via = source ? turnSource(source) : undefined;
  const ended = (state ? turnState(state) : undefined) ?? (!mine && state === 'completed' && !text.trim() && !guideActions.length && !sticker ? t('domain:reply.empty') : undefined);
  const { onContextMenu, onKeyDown, menu } = useMessageMenu(text, turnId, { onQuote: onQuote && ((q) => onQuote(q, { kind: mine ? 'me' : 'ai', at, turn_id: turnId })), onOpenTrace }, mems);
  const row = useRowIn<HTMLDivElement>(!!fresh, mine);
  return (
    <div ref={row} className={styles.msg} data-g="cell" data-kind={mine ? 'me' : 'ai'} data-first={first || undefined} data-sel={selected || undefined} data-new={fresh || undefined}>
      <Who name={mine ? t('message.user') : roleName} at={at} via={via} />
      <Bubble kind={mine ? 'me' : 'her'} head={mine ? undefined : headUrl} own={mine && <MyHead />} name={roleName} first={first} tabIndex={-1} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
        {emote ? <EmoteFace src={emote.icon} name={text} /> : (text || streaming) && <MessageText text={text} streaming={streaming} />}
        {!mine && !streaming && guideActions.length > 0 && <GuideActions turnId={turnId} actions={guideActions} />}
        {ended && <p className={styles.ended}>{failure ? <ReplyFailure {...failure} /> : `■ ${ended}`}</p>}
      </Bubble>
      {sticker && !streaming && <img className={styles.sticker} src={sticker.src} alt={t('message.sticker', { name: roleName })} draggable={false} />}
      {files && conv && <ReplyFiles files={files} conv={conv} />}
      {!mine && (learned.length > 0 || textOnly) && (
        <span className={styles.foot}>
          {learned.length > 0 && (
            <Btn variant="ghost" size="sm" go onClick={() => navigate({ page: 'memory', view: 'about', sel: learned[0]?.id })}>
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
}, sameRow);
