import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { Confirm } from '../../../shell/feedback';
import { GameCardBack } from '../GameCard';
import { useTableSeats } from './useTableSeats';
import { Avatar } from './Avatar';
import { useRegions } from '../hooks/useRegions';
import { dealLandlord, openTable, playLandlord, startGame, type CardRoom, type WireTable } from './api';
import { GameKey, JokerCard, TableCard } from './art';
import { FinalResult } from './FinalSettle';
import { Frame } from './Pending';
import { SUITS } from './gameUi';
import { TableKey } from './TableKey';
import h from '../CardsRoot.module.css';
import final from './FinalSettle.module.css';
import panel from './panel.module.css';
import s from './CardRoomView.module.css';

type Match = Extract<CardRoom, { mode: 'landlord' }>;
type Props = {
  room: CardRoom;
  faces: CardFaces | null;
  missing: boolean;
  position: CSSProperties | undefined;
  backdrops: CSSProperties;
  busy: boolean;
  failure: string | null;
  leave: () => void;
  retry: () => void;
  run: (key: string, request: () => Promise<WireTable>) => Promise<void>;
};

function Face({ id, faces }: { id: number; faces: CardFaces | null }) {
  if (id >= 52) return <JokerCard big={id === 53} faces={faces} />;
  return <TableCard faces={faces} card={{ rank: (Math.floor(id / 4) + 2) % 13 + 1, suit: SUITS[id % 4]!,
    uid: id, face_up: true, temp: false, enh: null }} />;
}

function Cards({ cards, faces }: { cards: number[]; faces: CardFaces | null }) {
  return <span className={s.cards}>{cards.map(id => <span key={id} className={h.front}><Face id={id} faces={faces} /></span>)}</span>;
}

export function CardRoomView({ room, faces, missing, position, backdrops, busy, failure, leave, retry, run }: Props) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLDivElement>(null);
  useRegions(ref);
  const [modal, setModal] = useState<'rules' | 'leave' | 'players' | null>(null);
  // A dialog of the deal being played must not lie over its result.
  const over = room.phase === 'game_over';
  useEffect(() => setModal(null), [over]);
  const seats = useTableSeats(room.mode === 'landlord' ? room.guests : []);
  const names = [seats.user.name, seats.character.name, seats.guest1.name];
  const deal = () => void run('deal', dealLandlord);
  const state = busy ? 'notSelect' : 'normal';
  const reason = t('reason.busy');
  const landlordWon = room.mode === 'landlord' && room.winner === room.landlord;
  const won = room.mode === 'landlord' && landlordWon === (room.landlord === 0);
  return <div ref={ref} className={h.root} style={backdrops} data-surface-root="cards" data-theme="dark" data-phase={room.phase}>
    {over ? <FinalResult title={t('ddz.name')} place={won ? 'first' : 'second'}
      result={t(won ? 'final.first' : 'final.second')} user={{ name: names[0]! }} busy={busy} onLobby={() => void run('lobby', openTable)} onAgain={deal}>
      <section className={`${final.block} ${s.outcome}`}>
        <h3>{t(landlordWon ? 'ddz.landlordWins' : 'ddz.farmersWin')}</h3>
        <p>{t('ddz.finished', { name: names[room.winner!]! })}</p>
        {names.map((name, i) => <p key={i}>{name} · {t(room.landlord === i ? 'ddz.landlord' : 'ddz.farmer')} · {t('ddz.remaining', { n: room.counts[i]! })}</p>)}
        <Cards cards={room.target} faces={faces} />
      </section>
    </FinalResult> : <section className={h.hud} style={position} aria-label={t('aria.table')} inert={modal !== null}>
      <div className={h.title}>
        <TableKey tone="leave" state={busy && !failure ? 'notSelect' : 'normal'} reason={reason}
          onPress={() => room.mode === 'lobby' ? leave() : setModal('leave')}>{t('key.leave')}</TableKey>
        {room.mode === 'lobby' ? <span className={h.round}>{t('ddz.title')}</span> :
          <span className={`${panel.dark} ${s.key}`} data-region><GameKey label={t('ddz.rules')} busy={false} off={null} onPress={() => setModal('rules')} /></span>}
      </div>
      {room.mode === 'lobby' ? <>
        <TableKey tone="stand" state={state} reason={reason} onPress={() => setModal('players')}>{t('ddz.twenty')}</TableKey>
        <TableKey tone="go" state={state} reason={reason} onPress={deal}>{t('ddz.name')}</TableKey>
      </> : <Round key={room.deal} game={room} busy={busy} run={run} faces={faces} names={names} heads={[undefined, seats.character.head, seats.guest1.head]} />}
      {missing && <p className={h.artMissing}>{t('artMissing')}</p>}
    </section>}
    {failure && <div role="alert" className={h.shopFailure} data-region>{failure}
      <GameKey label={t('ddz.retry')} busy={false} off={null} onPress={retry} /></div>}
    {modal === 'players' && <Frame kind="players" title={t('ddz.twenty')} line={t('group.choose')} busy={busy}
      keys={[{ tone: 'skip', label: t('ddz.back'), onPress: () => setModal(null) },
        ...([2, 3, 4] as const).map(n => ({ tone: 'alt' as const, label: t('group.players', { n }), onPress: () => void run('start', () => startGame(n)) }))]}>
      <div className={s.rules}><p>{t('group.extra')}</p></div>
    </Frame>}
    {modal === 'rules' && <Frame kind="rules" title={t('ddz.rules')} line={t('ddz.name')} busy={false}
      keys={[{ tone: 'alt', label: t('ddz.back'), onPress: () => setModal(null) }]}>
      <div className={s.rules}>{(['goal', 'order', 'groups', 'runs', 'wings', 'bombs'] as const).map(key => <p key={key}>{t(`ddz.${key}`)}</p>)}</div>
    </Frame>}
    {modal === 'leave' && <div className={h.leaving} data-region>
      <Confirm danger title={t('leaving.title')} note={t('ddz.quit')} cancelLabel={t('leaving.stay')} confirmLabel={t('key.leave')}
        onCancel={() => setModal(null)} onConfirm={() => { setModal(null); leave(); }} />
    </div>}
  </div>;
}

function Round({ game: g, busy, run, faces, names, heads }: Pick<Props, 'busy' | 'run' | 'faces'> & {
  game: Match; names: string[]; heads: (string | undefined)[];
}) {
  const { t } = useTranslation('play');
  const [pick, select] = useState({ revision: -1, cards: [] as number[] });
  const chosen = pick.revision === g.revision ? pick.cards : [];
  const mine = g.turn === 0;
  const role = (i: number) => g.landlord === null ? '' : t(g.landlord === i ? 'ddz.landlord' : 'ddz.farmer');
  const act = (action: 'call' | 'decline' | 'pass' | 'play') => void run(action, () =>
    playLandlord({ action, revision: g.revision, ...(action === 'play' ? { cards: chosen } : {}) }));
  const target = g.history.findLast(row => row.action === 'play');
  const turn = g.phase === 'bid' ? 'bid' : g.lead === null ? 'lead' : 'follow';
  const state = busy ? 'notSelect' : 'normal';
  const reason = t('reason.busy');
  // From the shown hint to the one after it, from any other selection to the first.
  const hint = (g.hints.findIndex(cards => cards.length === chosen.length && cards.every(c => chosen.includes(c))) + 1) % g.hints.length;
  return <>
    <div className={s.opponents}>
      {[2, 1].map(i => {
        const last = g.history.findLast(row => row.seat === i);
        return <div key={i} className={h.status}>
          <span className={h.round} title={names[i]}>{heads[i] && <Avatar className={h.head} src={heads[i]} />}<b>{names[i]}</b> {role(i)} · {t('ddz.remaining', { n: g.counts[i]! })}</span>
          {last && (g.phase === 'bid' || last.kind || last.action === 'pass') &&
            <span className={h.says}>{last.kind ? t(`ddz.kinds.${last.kind}`) : t(`ddz.${last.action}`)}</span>}
        </div>;
      })}
    </div>
    <div className={s.kitty}>
      <span className={h.round}>{g.landlord === null ? t(g.deal > 1 ? 'ddz.redeal' : 'ddz.hidden') : t('ddz.kitty')}</span>
      <Cards cards={g.kitty} faces={faces} />
    </div>
    <div className={s.turn} role="status">
      <span className={h.round}>{role(g.turn)}{g.landlord !== null && ' · '}{t(`ddz.${turn}`, { name: names[g.turn]! })}</span>
      {g.lead !== null && target?.kind && <><span className={h.round}>{t(`ddz.kinds.${target.kind}`)}</span><Cards cards={g.target} faces={faces} /></>}
      {mine && g.phase === 'trick' && !g.playable && <span className={h.round}>{t('ddz.none')}</span>}
    </div>
    {mine && (g.phase === 'bid' ? <>
      <TableKey tone="stand" state={state} reason={reason} onPress={() => act('decline')}>{t('ddz.decline')}</TableKey>
      <TableKey tone="go" state={state} reason={reason} onPress={() => act('call')}>{t('ddz.call')}</TableKey>
    </> : <>
      {g.lead !== null && <TableKey tone="stand" state={state} reason={reason} onPress={() => act('pass')}>{t('ddz.pass')}</TableKey>}
      {!!g.hints.length && <span className={`${panel.dark} ${s.key} ${s.hint}`} data-region>
        <GameKey label={t('ddz.hint')} busy={busy} off={busy ? reason : null}
          onPress={() => select({ revision: g.revision, cards: g.hints[hint]! })} />
      </span>}
      {g.playable && <TableKey tone="go" state={!chosen.length ? 'empty' : state} reason={busy ? reason : t('reason.notNow')} onPress={() => act('play')}>{t('ddz.play')}</TableKey>}
    </>)}
    <ol className={`${h.fan} ${s.hand}`} aria-label={t('aria.handUser')}>
      {g.hand.map((id, i) => <li key={id} className={h.slot} data-fresh={faces && g.phase === 'bid' || undefined}
        style={{ '--a': '0deg', '--n': i / 5 } as CSSProperties}>
        <button type="button" data-region aria-pressed={chosen.includes(id)} disabled={!mine || busy || g.phase !== 'trick'}
          onClick={() => select({ revision: g.revision, cards: chosen.includes(id) ? chosen.filter(c => c !== id) : [...chosen, id] })}>
          <span className={h.flip}>
            <span className={h.front}><Face id={id} faces={faces} /></span>
            {faces && <span className={h.rear}><GameCardBack faces={faces} /></span>}
          </span>
        </button>
      </li>)}
    </ol>
  </>;
}
