import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { Confirm } from '../../../shell/feedback';
import { hud } from './gameUi';
import { useTableSeats } from './useTableSeats';
import { useRegions } from '../hooks/useRegions';
import { useActiveCharacter } from '../hooks/useActiveCharacter';
import { useLandlordSound } from './sound';
import { dealLandlord, openTable, startGame, type CardRoom, type WireTable } from './api';
import { GameKey } from './art';
import { FinalResult } from './FinalSettle';
import { Cards, LandlordTable } from './LandlordTable';
import { LandlordSeat, LandlordTypes } from './LandlordTypes';
import { Tutorial } from './Tutorial';
import { Bar, Group, Leave, Part, Tints } from './parts';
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
  /** A request is out; a table that is only out of date can still be left. */
  leaving: boolean;
  failure: string | null;
  leave: () => void;
  /** Null while the failure is of a step, not of a read. */
  retry: (() => void) | null;
  run: (key: string, request: () => Promise<WireTable>) => Promise<void>;
};

export function CardRoomView({ room, faces, missing, position, backdrops, busy, leaving, failure, leave, retry, run }: Props) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLDivElement>(null);
  useRegions(ref);
  const [modal, setModal] = useState<'types' | 'guide' | 'leave' | number | null>(null);
  // A dialog of the lobby must not lie over the deal, nor one of the deal over its result.
  const over = room.phase === 'game_over';
  useEffect(() => setModal(null), [over, room.mode]);
  const seats = useTableSeats(room.mode === 'landlord' ? room.guests : []);
  useLandlordSound(room, useActiveCharacter()?.id);
  const names = [seats.user.name, seats.character.name, seats.guest1.name];
  const heads = [undefined, seats.character.head, seats.guest1.head];
  const deal = (level: 'easy' | 'hard') => void run('deal', () => dealLandlord({ level }));
  const landlordWon = room.mode === 'landlord' && room.winner === room.landlord;
  const won = room.mode === 'landlord' && landlordWon === (room.landlord === 0);
  return <div ref={ref} className={h.root} style={backdrops} data-surface-root="cards" data-theme="dark" data-phase={room.phase}>
    {over ? <FinalResult over={<Figures landlordWon={landlordWon} />} title={t('ddz.name')} sub={t('ddz.settle')} place={won ? 'first' : 'second'} label={t(landlordWon ? 'ddz.landlordWins' : 'ddz.farmersWin')}
      result={t(won ? 'final.won' : 'final.lost')} busy={busy} onLobby={() => void run('lobby', openTable)} onAgain={() => room.mode === 'landlord' && deal(room.level)}
      players={names.map((name, i) => ({ key: `${i}`, name, head: heads[i], won: (room.landlord === i) === landlordWon,
        note: <><img className={s.badge} src={hud(`deco_card_game_hud_${room.landlord === i ? '128' : '131'}`)} alt="" draggable={false} />
          {`${t(room.landlord === i ? 'ddz.landlord' : 'ddz.farmer')} · ${t('ddz.remaining', { n: room.counts[i]! })}`}</> }))}>
      <section className={`${final.block} ${s.outcome}`}>
        <h3>{t('ddz.finished', { name: names[room.winner!]! })}</h3>
        <Cards cards={room.target} faces={faces} width={58} step={29} />
      </section>
    </FinalResult> : <section className={h.hud} style={position} aria-label={t('aria.table')} data-veil={modal === 'guide' || modal === 'leave' ? modal : undefined} inert={modal !== null}>
      {room.mode === 'lobby' ? <Lobby off={busy ? t('reason.busy') : null} startOff={room.seated ? null : t('reason.sitting')} leaveOff={leaving ? t('reason.busy') : null} onLeave={leave}
        onTwenty={(players, level) => void run('start', () => startGame({ players, level }))} onLandlord={deal} />
        : <LandlordTable key={room.deal} game={room} busy={busy} leaving={leaving} run={run} faces={faces} names={names} heads={heads}
        onLeave={() => setModal('leave')} onTypes={() => setModal('types')} onHelp={() => setModal('guide')} onInfo={setModal} />}
      {missing && <p className={h.artMissing}>{t('artMissing')}</p>}
    </section>}
    {failure && <div role="alert" className={h.shopFailure} data-region>{failure}
      {retry && <GameKey label={t('ddz.retry')} busy={false} off={null} onPress={retry} />}</div>}
    {typeof modal === 'number' && room.mode === 'landlord' && <LandlordSeat name={names[modal]!} count={room.counts[modal]!}
      landlord={room.landlord === null ? null : room.landlord === modal} onClose={() => setModal(null)} />}
    {modal === 'guide' && <Tutorial mode="landlord" onClose={() => setModal(null)} />}
    {modal === 'types' && <LandlordTypes faces={faces} onClose={() => setModal(null)} />}
    {modal === 'leave' && <div className={h.leaving} data-region>
      <Confirm danger title={t('leaving.title')} cancelLabel={t('leaving.stay')} confirmLabel={t('key.leave')}
        onCancel={() => setModal(null)} onConfirm={() => { setModal(null); leave(); }} />
    </div>}
  </div>;
}

/** What to play, on the table's own keys: the game first, then how many play and how hard the others are. */
function Lobby({ off, startOff, leaveOff, onLeave, onTwenty, onLandlord }: {
  off: string | null; startOff: string | null; leaveOff: string | null; onLeave: () => void; onTwenty: (players: 2 | 3 | 4, level: 'easy' | 'hard') => void; onLandlord: (level: 'easy' | 'hard') => void;
}) {
  const { t } = useTranslation('play');
  const [game, setGame] = useState<'twenty' | 'landlord' | null>(null);
  const [players, setPlayers] = useState<2 | 3 | 4>(2);
  const [level, setLevel] = useState<'easy' | 'hard'>('easy');
  return <>
    <Tints />
    <Leave off={leaveOff} onPress={onLeave} />
    <Group at={[-708, 662]}><p className={s.title}>{game ? t(game === 'twenty' ? 'ddz.twenty' : 'ddz.name') : t('ddz.title')}</p></Group>
    {game ? <>
      <Bar side="right" label={t('key.start')} off={off ?? startOff} onPress={() => (game === 'twenty' ? onTwenty(players, level) : onLandlord(level))}
        icon={<Part art="100" box={[0, 0, 144, 88]} tint="black" />} />
      <Bar side="left" tint="dark" label={t('ddz.back')} off={off} onPress={() => setGame(null)} icon={<Part art="btn_common_return" box={[0, 0, 60, 60]} />} />
      <Group at={[0, 118]} bottom><div className={s.setup}>
        {game === 'twenty' && <Pick label={t('group.choose')} value={players} options={[2, 3, 4]} name={(n) => t('group.players', { n })} onPick={setPlayers} />}
        <Pick label={t('ddz.level')} value={level} options={['easy', 'hard']} name={(l) => t(`ddz.${l}`)} onPick={setLevel} />
        {game === 'twenty' && players > 2 && <p>{t('group.extra')}</p>}
      </div></Group>
    </> : <>
      <Bar side="left" tint="blue" label={t('ddz.twenty')} off={off} onPress={() => setGame('twenty')} icon={<Logo art="icon_multiplayer_title_1" />} />
      <Bar side="right" label={t('ddz.name')} off={off} onPress={() => setGame('landlord')} icon={<Logo art="icon_multiplayer_title_2" />} />
    </>}
  </>;
}

/** A mode's logo, on the dark square it needs to read against a key's colour. */
const Logo = ({ art }: { art: string }) => <>
  <Part art="bg_common_r10_shadown_p2" box={[0, 0, 96, 96]} tint="plate" />
  <Part art={art} box={[0, 0, 84, 84]} /></>;

function Pick<T extends string | number>({ label, value, options, name, onPick }: { label: string; value: T; options: readonly T[]; name: (v: T) => string; onPick: (v: T) => void }) {
  const id = useId();
  return <div className={s.pick} role="group" aria-labelledby={id}>
    <span id={id}>{label}</span>
    {options.map((o) => <button key={o} type="button" data-region aria-pressed={o === value} onClick={() => onPick(o)}>{name(o)}</button>)}
  </div>;
}

/** The game's figures beside the result: the winning side cheers, the other slumps. */
function Figures({ landlordWon }: { landlordWon: boolean }) {
  const art = (n: string, className: string) => <img className={className} src={hud(`deco_card_game_hud_${n}`)} alt="" draggable={false} />;
  return (
    <div className={s.figures} data-winner={landlordWon ? 'landlord' : 'farmers'} aria-hidden="true">
      {art('194', s.emblem!)}
      {landlordWon ? <>
        <span className={s.cheer}>{art('199_2', s.body!)}{art('199_1', s.face!)}{art('199_3', s.star!)}</span>
        {[0, 1].map((i) => <span key={i} className={s.slump}>{art('201_1', s.body!)}{art('201_2', s.face!)}</span>)}
      </> : <>
        {art('197', s.dance!)}
        {art('214', s.slumped!)}
      </>}
    </div>
  );
}
