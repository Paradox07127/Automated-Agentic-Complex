import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { Confirm } from '../../../shell/feedback';
import { useTableSeats } from './useTableSeats';
import { useRegions } from '../hooks/useRegions';
import { dealLandlord, openTable, startGame, type CardRoom, type WireTable } from './api';
import { GameKey } from './art';
import { FinalResult } from './FinalSettle';
import { Frame } from './Pending';
import { Cards, LandlordTable } from './LandlordTable';
import { LandlordTypes } from './LandlordTypes';
import { TableKey } from './TableKey';
import h from '../CardsRoot.module.css';
import final from './FinalSettle.module.css';
import s from './CardRoomView.module.css';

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

export function CardRoomView({ room, faces, missing, position, backdrops, busy, failure, leave, retry, run }: Props) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLDivElement>(null);
  useRegions(ref);
  const [modal, setModal] = useState<'types' | 'leave' | 'players' | 'level' | null>(null);
  /** The twenty-one game whose difficulty is asked for; null for a landlord one. */
  const [players, setPlayers] = useState<2 | 3 | 4 | null>(null);
  // A dialog of the lobby must not lie over the deal, nor one of the deal over its result.
  const over = room.phase === 'game_over';
  useEffect(() => setModal(null), [over, room.mode]);
  const seats = useTableSeats(room.mode === 'landlord' ? room.guests : []);
  const names = [seats.user.name, seats.character.name, seats.guest1.name];
  const deal = (level: 'easy' | 'hard') => void run('deal', () => dealLandlord({ level }));
  const state = busy ? 'notSelect' : 'normal';
  const reason = t('reason.busy');
  const landlordWon = room.mode === 'landlord' && room.winner === room.landlord;
  const won = room.mode === 'landlord' && landlordWon === (room.landlord === 0);
  return <div ref={ref} className={h.root} style={backdrops} data-surface-root="cards" data-theme="dark" data-phase={room.phase}>
    {over ? <FinalResult title={t('ddz.name')} place={won ? 'first' : 'second'}
      result={t(won ? 'final.first' : 'final.second')} user={{ name: names[0]! }} busy={busy} onLobby={() => void run('lobby', openTable)} onAgain={() => room.mode === 'landlord' && deal(room.level)}>
      <section className={`${final.block} ${s.outcome}`}>
        <h3>{t(landlordWon ? 'ddz.landlordWins' : 'ddz.farmersWin')}</h3>
        <p>{t('ddz.finished', { name: names[room.winner!]! })}</p>
        {names.map((name, i) => <p key={i}>{name} · {t(room.landlord === i ? 'ddz.landlord' : 'ddz.farmer')} · {t('ddz.remaining', { n: room.counts[i]! })}</p>)}
        <Cards cards={room.target} faces={faces} width={58} step={29} />
      </section>
    </FinalResult> : <section className={h.hud} style={position} aria-label={t('aria.table')} inert={modal !== null}>
      {room.mode === 'lobby' ? <>
        <div className={h.title}>
          <TableKey tone="leave" state={busy && !failure ? 'notSelect' : 'normal'} reason={reason} onPress={leave}>{t('key.leave')}</TableKey>
          <span className={h.round}>{t('ddz.title')}</span>
        </div>
        <TableKey tone="stand" state={state} reason={reason} onPress={() => setModal('players')}>{t('ddz.twenty')}</TableKey>
        <TableKey tone="go" state={state} reason={reason} onPress={() => { setPlayers(null); setModal('level'); }}>{t('ddz.name')}</TableKey>
      </> : <LandlordTable key={room.deal} game={room} busy={busy} run={run} faces={faces} names={names} heads={[undefined, seats.character.head, seats.guest1.head]}
        onLeave={() => setModal('leave')} onTypes={() => setModal('types')} />}
      {missing && <p className={h.artMissing}>{t('artMissing')}</p>}
    </section>}
    {failure && <div role="alert" className={h.shopFailure} data-region>{failure}
      <GameKey label={t('ddz.retry')} busy={false} off={null} onPress={retry} /></div>}
    {modal === 'players' && <Frame key="players" kind="players" title={t('ddz.twenty')} line={t('group.choose')} busy={busy}
      keys={[{ tone: 'skip', label: t('ddz.back'), onPress: () => setModal(null) },
        ...([2, 3, 4] as const).map(n => ({ tone: 'alt' as const, label: t('group.players', { n }), onPress: () => { setPlayers(n); setModal('level'); } }))]}>
      <div className={s.rules}><p>{t('group.extra')}</p></div>
    </Frame>}
    {modal === 'level' && <Frame key="level" kind="level" title={t(players ? 'ddz.twenty' : 'ddz.name')} line={t('ddz.level')} busy={busy}
      keys={[{ tone: 'skip', label: t('ddz.back'), onPress: () => setModal(players && 'players') },
        ...(['easy', 'hard'] as const).map(level => ({ tone: 'alt' as const, label: t(`ddz.${level}`),
          onPress: () => players ? void run('start', () => startGame({ players, level })) : deal(level) }))]}>
      {null}
    </Frame>}
    {modal === 'types' && <LandlordTypes faces={faces} onClose={() => setModal(null)} />}
    {modal === 'leave' && <div className={h.leaving} data-region>
      <Confirm danger title={t('leaving.title')} note={t('ddz.quit')} cancelLabel={t('leaving.stay')} confirmLabel={t('key.leave')}
        onCancel={() => setModal(null)} onConfirm={() => { setModal(null); leave(); }} />
    </div>}
  </div>;
}
