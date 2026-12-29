// What may be played in Dou Dizhu: the game's own list (prefab cardtypelistnode), slid in over the screen's right.
import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { useOverlayFocus } from '../../../ui/Dialog';
import { SUITS } from './gameUi';
import { Cards } from './LandlordTable';
import { Part, Words } from './parts';
import s from './LandlordTypes.module.css';

/** The game's examples (CardGameDoudizhuCardTypeTable): suit letter and rank, 14 and 15 the jokers; `more`: the run may go on. */
const TYPES = [
  { kind: 'single', cards: 'd1' }, { kind: 'pair', cards: 'd1 s1' }, { kind: 'triple', cards: 'd1 s1 h1' },
  { kind: 'triple_single', cards: 'd1 s1 h1', wings: 'd3' }, { kind: 'triple_pair', cards: 'd1 s1 h1', wings: 'd3 c3' },
  { kind: 'bomb_single', cards: 'd1 s1 h1 c1', wings: 'd3 d4' }, { kind: 'bomb_pair', cards: 'd1 s1 h1 c1', wings: 'd3 c3 d6 s6' },
  { kind: 'plane', cards: 'd3 s3 h3 d4 c4 h4', wings: 'd5 d6' }, { kind: 'straight', cards: 'd3 s4 h5 c6 h7', more: true },
  { kind: 'pairs', cards: 'd3 s3 d4 s4 d5 s5', more: true }, { kind: 'bomb', cards: 'd1 s1 h1 c1' }, { kind: 'rocket', cards: 'd14 d15' },
] as const satisfies readonly { kind: string; cards: string; wings?: string; more?: true }[];

const ids = (cards: string) => cards.split(' ').map((c) => {
  const rank = Number(c.slice(1));
  return rank > 13 ? 38 + rank : (rank + 10) % 13 * 4 + SUITS.findIndex((suit) => suit[0] === c[0]);
});
const CARD = 79, STEP = 29.3;
const width = (n: number) => CARD + STEP * (n - 1);

function Heading({ children }: { children: string }) {
  return <h3 className={s.heading}><Part art="bg_collection_tag_r16" box={[21.5, 0, 299, 36]} /><Part art="180" box={[-144, 0, 24, 24]} /><Part art="181" box={[-103, 0, 20, 24]} tint="grey" />
    <Words box={[35, 0, 246, 34]} size={26} color="#323232" end="left">{children}</Words></h3>;
}

function Type({ type, faces }: { type: (typeof TYPES)[number]; faces: CardFaces | null }) {
  const { t } = useTranslation('play');
  const cards = ids(type.cards), wings = 'wings' in type ? ids(type.wings) : [], end = 90 + width(cards.length);
  return <li className={s.type}><div className={s.middle}>
    <Part art="185" box={[0, -3, 946, 224]} /><Part art="187" box={[-425, 67.5, 44, 44]} /><Part art="186" box={[347, 67.5, 200, 32]} alpha={0.2} />
    <Part art="188" box={[-437, -85.5, 16, 12]} /><Part art="189" box={[132, -86.5, 80, 16]} tint="grey" /><Part art="190" box={[429, -88.5, 60, 20]} tint="grey" />
    <Cards cards={cards} faces={faces} width={CARD} step={STEP} x={90 + width(cards.length) / 2} y={-14} />
    {wings.length > 0 && <><Part art="191" box={[end + 14, -14, 20, 24]} />
      <Cards cards={wings} faces={faces} width={CARD} step={STEP} x={end + 28 + width(wings.length) / 2} y={-14} /></>}
    {'more' in type && <Part art="300" box={[end + 38, -14, 68, 12]} />}
  </div><h4>{t(`ddz.kinds.${type.kind}`)}</h4><p>{t(`ddz.how.${type.kind}`)}</p></li>;
}

/** The game's sheet over the screen's right, with its title and a way to close it. */
function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLElement>(null);
  const trap = useOverlayFocus(ref, onClose);
  return <section ref={ref} onKeyDown={trap} className={s.panel} role="dialog" aria-modal="true" aria-label={title} data-region>
    <header className={s.head}>
      <Part art="137" box={[-135, -14, 696, 100]} tint="tab" /><Part box={[479, -52, 538, 20]} tint="tab" />
      <Part art="141" box={[278, 9, 138, 138]} tint="leaf" alpha={0.2} /><Part art="134" box={[134, -53, 1228, 22]} tint="green" tile={[348, 24]} />
      <h2>{title}</h2>
    </header>
    <button type="button" className={s.close} aria-label={t('ddz.close')} title={t('ddz.close')} onClick={onClose} />
    <div className={s.list} tabIndex={0}>{children}</div>
    <footer className={s.foot}><Part art="192" box={[0, 0, 960, 20]} alpha={0.2} tile={[776, 20]} /></footer>
  </section>;
}

/** 玩法说明 of twenty-one. */
export function TwentyRules({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('play');
  return <Sheet title={t('help.title')} onClose={onClose}>
    {(['goal', 'cards', 'turn', 'settle', 'shop', 'enh'] as const).map((key) => <div key={key}>
      <Heading>{t(`help.${key}`)}</Heading>
      <div className={s.words}><p>{t(`help.${key}Text`)}</p></div>
    </div>)}
  </Sheet>;
}

export function LandlordTypes({ faces, onClose }: { faces: CardFaces | null; onClose: () => void }) {
  const { t } = useTranslation('play');
  return <Sheet title={t('ddz.types')} onClose={onClose}>
    <Heading>{t('ddz.rank')}</Heading>
    <div className={s.rank}><Part art="bg_common_r8_2" box={[0, -49.5, 911, 78]} tint="grey" /><Part art="bg_common_r8_2" box={[0, -74.5, 911, 10]} alpha={0.2} />
      <Part art="182" box={[2.6, -76.4, 732, 8]} /><Part art="183" box={[-412, -77.5, 68, 24]} /><Part art="184" box={[419, -79.5, 48, 20]} /><Part art="178" box={[0, 18.5, 908, 180]} /></div>
    <Heading>{t('ddz.pattern')}</Heading>
    <ul>{TYPES.map((type) => <Type key={type.kind} type={type} faces={faces} />)}</ul>
    <Heading>{t('ddz.rules')}</Heading>
    <div className={s.words}>{(['goal', 'follow', 'picking'] as const).map((key) => <p key={key}>{t(`ddz.${key}`)}</p>)}</div>
  </Sheet>;
}

/** A Dou Dizhu seat: its cards, its side and how that side wins. */
export function LandlordSeat({ name, count, landlord, onClose }: { name: string; count: number; landlord: boolean | null; onClose: () => void }) {
  const { t } = useTranslation('play');
  return <Sheet title={name} onClose={onClose}>
    <div className={s.words}>
      <p>{t('ddz.info.hand', { n: count })}</p>
      {landlord === null ? <p>{t('ddz.info.unknown')}</p> : <>
        <p>{t(landlord ? 'ddz.landlord' : 'ddz.farmer')}</p>
        <p>{t(landlord ? 'ddz.info.goalLandlord' : 'ddz.info.goalFarmer')}</p>
      </>}
      <p>{t('banner.seize')}</p>
    </div>
  </Sheet>;
}
