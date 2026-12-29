// The card games' sounds under game-ui/cardtable/: the game's cues, its music and her two recorded lines (audio.json). Each step
// of the table gives its cues; a build without the game art stays silent.
import { useEffect, useRef } from 'react';
import { getBridge } from '../../../bridge';
import { readCharacterVoice } from '../../../bridge/agentd';
import { playOnSpeaker } from '../../../data/speaker';
import type { CardRoom, WireGame } from './api';
import { gameUi } from './gameUi';

export type Cue = 'shuffle21' | 'shuffle3' | 'deal3' | 'draw' | 'play' | 'bust' | 'full' | 'delete' | 'change' | 'add' | 'bomb'
  | 'bid' | 'choose' | 'open' | 'order' | 'round' | 'turn' | 'victory' | 'settle21' | 'settle3';
export type Track = 'hall' | 'blackjack_normal' | 'blackjack_final' | 'blackjack_shop' | 'blackjack_score'
  | 'landlord_normal' | 'landlord_final' | 'landlord_score';
type Line = 'start' | 'victory';

/** audio.json: a cue is layers played together, each a list of takes one of which is picked. */
interface Sounds {
  cues: Record<Cue, string[][]>;
  music: Record<Track, string>;
  voices: Record<string, Partial<Record<'zh' | 'ja', Record<Line, string>>>>;
}

/** The music lies under the cues and her voice. */
const MUSIC_GAIN = 0.5;
/** The last round's stakes row of twenty-one, and the cards left that bring a Dou Dizhu deal to its end. */
const FINAL_ROUND = 8;
const FINAL_CARDS = 2;

let sounds: Promise<Sounds | null> | null = null;
let ctx: AudioContext | null = null;
const buffers = new Map<string, Promise<AudioBuffer>>();
let prefs = { effects: false, music: false, muted: false, volume: 1 };
/** Resolves once the settings are read: a sound asked for before that waits. */
let ready: Promise<void>, settle: () => void;
const unread = () => void (ready = new Promise((resolve) => (settle = resolve)));
unread();
/** The cues and lines that play, each with whether the settings still allow it. */
const sounding = new Map<AudioBufferSourceNode, () => boolean>();
let routed = Promise.resolve();
let wanted: Track | null = null;
let playing: { track: Track; source: AudioBufferSourceNode; gain: GainNode } | null = null;

const file = () => (sounds ??= fetch(gameUi('audio.json')).then((r) => (r.ok ? (r.json() as Promise<Sounds>) : null)).catch(() => (sounds = null)));

/** Brings what plays to 声音输出设备. */
function route() {
  const audio = ctx;
  if (audio) routed = routed.then(() => playOnSpeaker(audio)).catch((e) => console.error('setting the speaker failed', e));
}

async function output(): Promise<AudioContext> {
  if (!ctx) {
    ctx = new AudioContext();
    route();
  }
  await routed;
  return ctx;
}

function buffer(audio: AudioContext, path: string): Promise<AudioBuffer> {
  let hit = buffers.get(path);
  if (!hit) {
    hit = fetch(gameUi(path)).then((r) => r.arrayBuffer()).then((data) => audio.decodeAudioData(data));
    buffers.set(path, hit);
    hit.catch(() => buffers.delete(path));
  }
  return hit;
}

/** Null when `allowed` no longer holds once the sound is read. */
async function start(path: string, volume: number, allowed: () => boolean, loop = false) {
  const audio = await output();
  const source = audio.createBufferSource();
  source.buffer = await buffer(audio, path);
  if (!allowed()) return null;
  source.loop = loop;
  const gain = audio.createGain();
  gain.gain.value = volume;
  source.connect(gain).connect(audio.destination);
  source.start();
  return { source, gain };
}

async function sound(path: string, allowed: () => boolean) {
  const source = (await start(path, prefs.volume, allowed))?.source;
  if (!source) return;
  sounding.set(source, allowed);
  source.onended = () => sounding.delete(source);
}

const audible = () => prefs.effects;
const speaks = () => prefs.effects && !prefs.muted;
const failed = (e: unknown) => console.warn('card sound failed', e);

export function cue(name: Cue) {
  void Promise.all([file(), ready]).then(([all]) => {
    if (!all || !audible()) return;
    for (const takes of all.cues[name]) void sound(takes[Math.floor(Math.random() * takes.length)]!, audible).catch(failed);
  });
}

/** Her recorded line in her voice's language; 静音 keeps her quiet. */
function say(character: string | undefined, line: Line) {
  void Promise.all([file(), ready]).then(async ([all]) => {
    const lines = character ? all?.voices[character] : undefined;
    if (!lines || !speaks()) return;
    const voice = await readCharacterVoice(character!).catch(() => null);
    const path = (lines[voice?.language?.startsWith('ja') ? 'ja' : 'zh'] ?? lines.zh)?.[line];
    if (path) await sound(path, speaks);
  }).catch(failed);
}

let turning = 0;

/** Brings what plays to the wanted track and the settings. */
async function tune() {
  const mine = ++turning;
  const all = await file();
  if (mine !== turning) return;
  const track = all && prefs.music ? wanted : null;
  if (playing && playing.track === track) {
    playing.gain.gain.value = prefs.volume * MUSIC_GAIN;
    return;
  }
  playing?.source.stop();
  playing = null;
  // Minutes of music are large once decoded: only the track that plays stays.
  for (const [name, path] of Object.entries(all?.music ?? {})) if (name !== track) buffers.delete(path);
  if (!track) return;
  const next = await start(all!.music[track], prefs.volume * MUSIC_GAIN, () => mine === turning, true);
  if (next) playing = { track, ...next };
}

function music(track: Track | null) {
  wanted = track;
  void tune().catch(failed);
}

/** Follows 牌局音效, 牌局音乐, 牌局音量 and 静音 while the table is up, and silences everything with it. */
export function useSoundSettings() {
  useEffect(() => {
    const { settings } = getBridge();
    let live = true;
    let saved = prefs;
    const apply = () => {
      prefs = !live ? { ...saved, effects: false, music: false } : saved;
      sounding.forEach((allowed, source) => allowed() || source.stop());
      void tune().catch(failed);
    };
    const read = () => void settings.read().then(({ saved: v }) => {
      if (!live) return;
      saved = { effects: v.cardSounds !== false, music: v.cardMusic === true, muted: v.mute === true, volume: typeof v.cardVolume === 'number' ? v.cardVolume : 1 };
      apply();
      settle();
    }, failed);
    read();
    route();
    const offSettings = settings.onChange(({ ids }) => {
      read();
      if (ids.includes('soundOutput')) route();
    });
    // Absent outside a secure page.
    navigator.mediaDevices?.addEventListener('devicechange', route);
    return () => {
      live = false;
      offSettings();
      navigator.mediaDevices?.removeEventListener('devicechange', route);
      apply();
      unread();
    };
  }, []);
}

/** The cues of one step of twenty-one, as the table shows it. */
export function useTwentyOneSound(game: WireGame | null, character: string | undefined) {
  const last = useRef<string | null>(null);
  useEffect(() => {
    const track: Track = !game ? 'hall' : game.phase === 'shop' ? 'blackjack_shop' : game.phase === 'game_over' ? 'blackjack_score'
      : game.round >= FINAL_ROUND ? 'blackjack_final' : 'blackjack_normal';
    music(track);
  }, [game]);
  useEffect(() => {
    if (!game) return;
    const opening = game.reveal_left_s != null;
    // Her line waits until it is known who she is.
    if (opening && !character) return;
    // A read of the same step brings the same events: they sounded already, and so did those of the step the table opens on.
    const stamp = JSON.stringify([game.round, game.turn, game.phase, opening, game.events]);
    const before = last.current;
    last.current = stamp;
    if (stamp === before || (before === null && !opening)) return;
    if (opening) return say(character, 'start');
    const cues = new Set<Cue>();
    for (const e of game.events) {
      if (e.type === 'round_start') cues.add('shuffle21').add('round');
      else if (e.type === 'draw') cues.add('draw');
      else if (e.type === 'bust') cues.add('bust');
      else if (e.type === 'twenty_one') cues.add('full');
      else if (e.type === 'relic' || e.type === 'enhanced') cues.add('add');
      else if (e.type === 'discard') cues.add('delete');
      else if (e.type === 'card_change' || e.type === 'card_gain') cues.add('change');
      else if (e.type === 'buy') cues.add('choose');
      else if (e.type === 'game_end') cues.add('settle21');
    }
    if (game.pending?.kind === 'pack') cues.add('open');
    if (game.phase === 'play' && game.legal_actions.includes('stand')) cues.add('turn');
    cues.forEach(cue);
    if (game.events.some((e) => e.type === 'game_end') && game.winner === 'character') say(character, 'victory');
  }, [game, character]);
}

/** The cues of one step of Dou Dizhu; its lobby plays the hall's music. */
export function useLandlordSound(room: CardRoom, character: string | undefined) {
  const last = useRef<{ deal: number; history: string; phase: string } | null>(null);
  useEffect(() => {
    if (room.mode !== 'landlord') {
      last.current = null;
      music('hall');
      return;
    }
    music(room.phase === 'game_over' ? 'landlord_score' : room.landlord !== null && Math.min(...room.counts) <= FINAL_CARDS ? 'landlord_final' : 'landlord_normal');
    const before = last.current;
    const now = { deal: room.deal, history: JSON.stringify(room.history), phase: room.phase };
    // 再来一局 starts at deal 1 again.
    const dealt = room.phase === 'bid' && (!before || before.deal !== room.deal || before.phase === 'game_over') && !room.history.length;
    if (dealt && room.deal === 1 && !character) return;
    last.current = now;
    if (dealt) {
      cue('shuffle3');
      cue('deal3');
      if (room.deal === 1) say(character, 'start');
      return;
    }
    if (!before) return;
    const said = room.history.at(-1);
    if (room.phase === 'game_over' && before.phase !== 'game_over') {
      cue(said && bomb(said.cards) ? 'bomb' : 'play');
      cue('settle3');
      // She sits at seat 1.
      if ((room.winner === room.landlord) === (room.landlord === 1)) say(character, 'victory');
      return;
    }
    if (now.history === before.history || !said) return;
    if (said.action === 'call') cue('bid');
    else if (said.action === 'play') cue(bomb(said.cards) ? 'bomb' : 'play');
  }, [room, character]);
}

/** Four of a rank, or both jokers (cards 52 and 53 of the deck). */
const bomb = (cards: number[]) => (cards.length === 4 && new Set(cards.map((c) => Math.floor(c / 4))).size === 1) || (cards.length === 2 && cards.every((c) => c >= 52));
