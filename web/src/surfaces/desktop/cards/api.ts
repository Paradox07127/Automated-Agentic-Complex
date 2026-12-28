import type { CardSuit } from '../../../bridge';
import { get, post } from '../../../bridge/agentd';
import type { PlayBlackjackActRequestRequest, PlayBlackjackResponse, PlayBlackjackStartRequestRequest, PlayLandlordActRequestRequest, PlayLandlordStartRequestRequest } from '../../../bridge/agentd-routes.generated';

export type Action = PlayBlackjackActRequestRequest['action'];

/** Every /play/blackjack reply: the game, or null without one. */
export type WireTable = PlayBlackjackResponse;
export type WireGame = Extract<WireTable['game'], { dealer: string }>;
export type CardRoom = Extract<WireTable['game'], { mode: string }>;
/** Seats in dealing order. */
export type Who = WireGame['dealer'];
export type WireSide = WireGame['sides']['user'];
/** `rank` 1 (ace) to 13 (king); `temp`: the card leaves the deck at the round's end. */
export type WireCard = WireSide['hand'][number];
/** One of the last step's, in order; `delta` is a `gold` one's, `relic` and `effects` a `relic` one's. */
export type WireEvent = WireGame['events'][number];
/** What a relic did: `value` a number for the counted types (cap, points, extra, gold, hp), else the card as it is after it. */
export type WireEffect = NonNullable<WireEvent['effects']>[number];
export type WireShop = NonNullable<WireGame['shop']>;
export type WireSlot = WireShop['slots'][number];
/** A choice agentd waits for: a card pack (pick 1 of 3 or none), a card change (one of `cards` and one of `options`), a relic's
 *  suit, a look at 3 cards to draw 1 (play), keep or throw away a drawn rewind card (play). */
export type WirePending = NonNullable<WireGame['pending']>;
/** What a card change can do to the chosen card. */
export type ChangeOption = Extract<WirePending, { kind: 'change' }>['options'][number];

/** The answer to a pending choice: an offer's index (null skips a pack), a suit, keep or discard, a card change's deck index and
 *  option index (null changes nothing). */
export type Choice = number | CardSuit | 'keep' | 'discard' | { card: number; option: number } | null;

export type ShopAction = { action: 'buy' | 'lock'; slot: number } | { action: 'refresh' | 'finish' } | { action: 'pick'; choice: Choice };

/** The /feed event agentd sends after each step of the game, its own (her lone turn) included. */
export const TABLE_EVENT = 'blackjack';

export const readTable = () => get<WireTable>('/play/blackjack');
export const openTable = () => post<WireTable>('/play/table');
export const dealLandlord = (body: PlayLandlordStartRequestRequest) => post<WireTable>('/play/landlord/start', body);
export const playLandlord = (body: PlayLandlordActRequestRequest) => post<WireTable>('/play/landlord/act', body);
export const startGame = (body: PlayBlackjackStartRequestRequest) => post<WireTable>('/play/blackjack/start', body);
export const actOn = (action: Action) => post<WireTable>('/play/blackjack/act', { action });
export const leaveGame = () => post<WireTable>('/play/blackjack/leave');
/** The shop's steps and the answer to a pending choice, in the shop and during play. */
export const shopOn = (body: ShopAction) => post<WireTable>('/play/blackjack/shop', body);
