import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Field, Fold, Select } from '../../ui';
import { Pop } from '../../ui/game';
import { minSec } from '../../domain/time';
import i18next from '../../i18n';
import { TITLE, titleOk } from '../../features/character/MotionEditDialog';
import { MMD_UNREAD } from '../../features/character/labels';
import { MMD_IGNORED_REASON } from './labels';
import { hasVocal, NONE, offsetOf, soundFault, StagePick, Tracks, type Sound, type Track } from './Tracks';
import type { MmdImportPlan, MmdScan, MmdSong } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './ImportDialog.module.css';

/** motion_tool's longest motion. */
const MAX_SECONDS = 360;

const cut = (t: string, n: number) => [...t.trim()].slice(0, n).join('').trim();

/** Part of the stored title, unlike the page's ` │ `. */
const PART = ' \u00b7 ';

/** Each dance's title: the song's, and the body's label after it when several are chosen; the song's gives way to the label. */
const itemTitle = (title: string, song: MmdSong, body: number) => {
  if (song.bodies.length === 1) return title.trim();
  const part = PART + cut(song.bodies[body]!.label, TITLE / 2);
  return cut(title, TITLE - [...part].length) + part;
};

const index = (v: string) => (v === NONE ? null : Number(v));
const choice = (i: number | null) => (i === null ? NONE : String(i));
const tooLong = (song: MmdSong, body: number) => song.bodies[body]!.durationS > MAX_SECONDS;

/** What goes with one dancer. */
interface Media extends Sound {
  faces: number[];
  camera: string;
  stage: string;
}

/** What the user chose for one song, as its form holds it; `media` has a row for each of its bodies. */
interface Draft {
  on: boolean;
  title: string;
  bodies: number[];
  media: Media[];
}

const draftOf = (song: MmdSong): Draft => {
  const s = song.suggested, long = tooLong(song, s.body);
  return {
    on: !long, title: song.title, bodies: long ? [] : [s.body],
    media: s.media.map((m) => {
      const offset = String(m.bgmStartS ?? '');
      return { faces: m.face === null ? [] : [m.face], camera: choice(m.camera), stage: choice(m.stage), audio: choice(m.audio), offset, apart: m.vocal !== null, voice: choice(m.vocal), voiceOffset: offset, volume: 1,
        lyrics: choice(m.lyrics), lyricsOffset: '' };
    }),
  };
};

const OF_VOCAL = ['apart', 'voice', 'voiceOffset', 'volume'];

/** The media after a change to those of dancer `at`: a face is hers alone, the rest goes to every dancer who had the same, what is of the vocal
 *  only where the vocal file was the same too. */
const mediaWith = (all: Media[], at: number, to: Partial<Media>): Media[] => {
  const had = all[at]!;
  return all.map((m, i) => {
    if (i === at) return { ...m, ...to };
    const goes = (k: string) => k !== 'faces' && (m.voice === had.voice || !OF_VOCAL.includes(k));
    return { ...m, ...Object.fromEntries(Object.entries(to).filter(([k]) => goes(k) && m[k as 'camera'] === had[k as 'camera'])) };
  });
};

const itemsOf = (song: MmdSong, d: Draft) => d.bodies.map((body) => {
  const media = d.media[body]!, { faces, camera, stage, audio, offset, voice, voiceOffset, volume, lyrics, lyricsOffset } = media;
  return { body, title: itemTitle(d.title, song, body), faces, camera: index(camera), stage: index(stage), audio: index(audio), bgmStartS: audio === NONE ? null : offsetOf(offset)!,
    vocal: hasVocal(media) ? { audio: index(voice)!, offsetS: offsetOf(voiceOffset)!, volume } : null,
    lyrics: lyrics === NONE ? null : { file: index(lyrics)!, offsetS: offsetOf(lyricsOffset)! } };
});

/** Why the song cannot be imported as chosen. */
const faultOf = (d: Draft): string | null =>
  d.bodies.length === 0 ? i18next.t('mmd:import.needBody')
    : !titleOk(d.title) ? i18next.t('mmd:import.badName')
      : (d.bodies.map((b) => soundFault(d.media[b]!)).find((why) => why !== null) ?? null);

interface ImportDialogProps {
  token: string;
  scan: MmdScan;
  /** The name of the folder scanned; null for files. */
  folder: string | null;
  /** `list`: the name of the list the dances go into; null for none. */
  onImport: (plan: MmdImportPlan, list: string | null) => void;
  onCancel: () => void;
  /** Adds a file from anywhere to the `audio` or `lyrics` of song `song`; the index of it there, null when none was added. */
  onPickFile: (song: number, kind: 'audio' | 'lyrics') => Promise<number | null>;
  /** The same for the `stages` of song `song`. */
  onPickStage: (song: number, folder: boolean) => Promise<number | null>;
}

export function ImportDialog({ token, scan, folder, onImport, onCancel, onPickFile, onPickStage }: ImportDialogProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [drafts, setDrafts] = useState(() => scan.songs.map(draftOf));
  const [shown, setShown] = useState(0);
  const several = scan.songs.length > 1;
  const [listed, setListed] = useState(true);
  const change = (at: number, to: Partial<Draft>) => setDrafts((all) => all.map((d, i) => (i === at ? { ...d, ...to } : d)));

  const changeMedia = (at: number, dancer: number, to: Partial<Media>) =>
    setDrafts((all) => all.map((d, i) => (i === at ? { ...d, media: mediaWith(d.media, dancer, to) } : d)));

  const chosen = scan.songs.flatMap((song, at) => (drafts[at]!.on || !several ? [{ song, at, draft: drafts[at]! }] : []));
  const bad = chosen.map((c) => ({ ...c, why: faultOf(c.draft) })).find((c) => c.why !== null);
  const why = chosen.length === 0 ? t('import.needSong') : bad ? (several ? t('import.fix', { title: bad.draft.title.trim() || bad.song.title, why: bad.why! }) : bad.why) : null;
  const count = chosen.reduce((n, c) => n + c.draft.bodies.length, 0);
  const inList = folder !== null && (several || count > 1);
  const submit = () =>
    onImport({
      token,
      songs: chosen.map(({ song, at, draft: d }) => ({
        song: at, items: itemsOf(song, d), project: d.title.trim(),
      })),
    }, inList && listed ? folder : null);
  const form = (at: number) => (
    <SongForm
      key={at}
      song={scan.songs[at]!}
      draft={drafts[at]!}
      onChange={(to) => change(at, to)}
      onMedia={(dancer, to) => changeMedia(at, dancer, to)}
      onPickTrack={(dancer, track) => void onPickFile(at, track === 'lyrics' ? track : 'audio').then((i) => i !== null && changeMedia(at, dancer, { [track]: String(i) }))}
      onPickStage={(dancer, folder) => void onPickStage(at, folder).then((i) => i !== null && changeMedia(at, dancer, { stage: String(i) }))}
    />
  );
  const open = scan.songs.flatMap((song, i) => (song.bodies.some((_, b) => !tooLong(song, b)) ? [i] : []));
  const all = open.length > 0 && open.every((i) => drafts[i]!.on);

  return (
    <Pop
      open
      title={t('import.title')}
      width={several ? 'wide' : 540}
      onClose={onCancel}
      keepOnScrim
      actions={
        <>
          <Btn onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="primary" disabled={why != null} disabledReason={why ?? undefined} onClick={submit}>
            {several ? t('import.count', { count }) : t('common:actions.import')}
          </Btn>
        </>
      }
    >
      <div className={styles.form} data-mmd-import="">
        {several ? (
          <div className={styles.split}>
            <section className={styles.side} aria-label={t('import.songs')}>
              <label className={styles.all}>
                <input
                  type="checkbox"
                  className={styles.box}
                  aria-label={t('import.all')}
                  checked={all}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setDrafts((ds) => ds.map((d, i) => (open.includes(i) ? { ...d, on } : d)));
                  }}
                />
                <span>{t('import.all')}</span>
                <span className={styles.dur}>{`${chosen.length}/${scan.songs.length}`}</span>
              </label>
              <ul className={styles.songs} aria-label={t('import.songs')}>
                {scan.songs.map((song, i) => {
                  const d = drafts[i]!, off = !open.includes(i);
                  const first = d.bodies[0] ?? song.suggested.body, body = song.bodies[first]!, media = d.media[first]!;
                  const has = [media.camera !== NONE && t('library.camera'), media.stage !== NONE && t('library.stage'), media.audio !== NONE && t('library.music'), media.lyrics !== NONE && t('library.lyrics'), (media.faces.length > 0 || body.hasMorph) && t('library.lipSync')].filter(Boolean);
                  return (
                    <li key={i} className={styles.songRow} data-mmd-song={i} data-shown={shown === i || undefined} data-tone={off ? 'danger' : undefined}>
                      <input type="checkbox" className={styles.box} aria-label={d.title} checked={d.on} disabled={off} onChange={(e) => change(i, { on: e.currentTarget.checked })} />
                      <button type="button" className={styles.open} aria-pressed={shown === i} onClick={() => setShown(i)}>
                        <span className={styles.songName} title={d.title}>{d.title}</span>
                        <span className={styles.has}>{off ? t('import.tooLong', { max: MAX_SECONDS }) : has.join(' · ')}</span>
                        <span className={styles.dur}>{minSec(body.durationS)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
            <section className={styles.detail} aria-label={drafts[shown]!.title}>{form(shown)}</section>
          </div>
        ) : (
          form(0)
        )}
        {inList && (
          <label className={styles.pick}>
            <input type="checkbox" className={styles.box} checked={listed} onChange={(e) => setListed(e.currentTarget.checked)} />
            <span className={styles.label}>{t('import.toList', { name: folder })}</span>
          </label>
        )}
        {scan.ignored.length > 0 && (
          <Fold label={t('import.unused')} count={scan.ignored.length} autoOpen={scan.ignored.some((f) => f.reason in MMD_UNREAD)}>
            <ul className={styles.ignored} aria-label={t('import.unused')}>
              {scan.ignored.map((f, i) => (
                <li key={i}>
                  <span className={styles.file} title={f.name}>{f.name}</span>
                  <span className={styles.reason}>{MMD_UNREAD[f.reason] ?? MMD_IGNORED_REASON[f.reason] ?? f.reason}</span>
                </li>
              ))}
            </ul>
          </Fold>
        )}
      </div>
    </Pop>
  );
}

interface SongFormProps {
  song: MmdSong;
  draft: Draft;
  onChange: (to: Partial<Draft>) => void;
  onMedia: (dancer: number, to: Partial<Media>) => void;
  onPickTrack: (dancer: number, track: Track) => void;
  onPickStage: (dancer: number, folder: boolean) => void;
}

function SongForm({ song, draft, onChange, onMedia, onPickTrack, onPickStage }: SongFormProps) {
  const { t } = useTranslation('mmd');
  const longId = useId(), songId = useId();
  const [picked, setPicked] = useState<number | null>(null);
  const dancer = picked !== null && draft.bodies.includes(picked) ? picked : (draft.bodies[0] ?? song.suggested.body);
  const media = draft.media[dancer]!, set = (to: Partial<Media>) => onMedia(dancer, to);
  const ofEach = draft.bodies.length > 1 && (song.faces.length > 0 || draft.bodies.some((b) => JSON.stringify(draft.media[b]) !== JSON.stringify(media)));
  const toggle = (i: number, on: boolean) => onChange({ bodies: on ? [...draft.bodies, i].sort((a, b) => a - b) : draft.bodies.filter((x) => x !== i) });
  const options = (list: Array<{ name: string }>, none: string = t('import.none')) => [{ value: NONE, label: none }, ...list.map((f, i) => ({ value: String(i), label: f.name }))];
  return (
    <>
      <div className={styles.song}>
        <label className={styles.cap} htmlFor={songId}>{t('import.name')}</label>
        <Field id={songId} label={t('import.name')} value={draft.title} autoComplete="off" spellCheck={false} onChange={(title) => onChange({ title })} />
      </div>
      <fieldset className={styles.group}>
        <legend className={styles.head}>
          {t('import.body')}
        </legend>
        <ul className={styles.bodies} aria-label={t('import.body')}>
          {song.bodies.map((b, i) => {
            const long = tooLong(song, i);
            return (
              <li key={b.path} className={styles.body} data-mmd-body={i} data-tone={long ? 'danger' : undefined}>
                <label className={styles.pick} title={long ? t('import.tooLong', { max: MAX_SECONDS }) : undefined}>
                  <input
                    type="checkbox"
                    className={styles.box}
                    checked={draft.bodies.includes(i)}
                    disabled={long}
                    aria-describedby={long ? longId : undefined}
                    onChange={(e) => toggle(i, e.currentTarget.checked)}
                  />
                  <span className={styles.label}>{b.label}</span>
                  <span className={styles.model}>{b.model}</span>
                  <span className={styles.dur}>{`${b.durationS.toFixed(1)} s`}</span>
                </label>
              </li>
            );
          })}
        </ul>
        <span id={longId} hidden>{t('import.tooLong', { max: MAX_SECONDS })}</span>
      </fieldset>
      {ofEach && (
        <div className={styles.dancer}>
          <Select label={t('import.dancer')} prefix={t('import.dancer')} value={String(dancer)} onChange={(v) => setPicked(Number(v))}
            options={draft.bodies.map((b) => ({ value: String(b), label: song.bodies[b]!.label }))} />
        </div>
      )}
      {song.faces.length > 1 && (
        <fieldset className={styles.group}>
          <legend className={styles.head}>{t('library.lipSync')}</legend>
          <ul className={styles.bodies} aria-label={t('library.lipSync')}>
            {song.faces.map((f, i) => (
              <li key={f.path} className={styles.body}>
                <label className={styles.pick}>
                  <input type="checkbox" className={styles.box} checked={media.faces.includes(i)}
                    onChange={(e) => set({ faces: e.currentTarget.checked ? [...media.faces, i].sort((a, b) => a - b) : media.faces.filter((x) => x !== i) })} />
                  <span className={styles.label}>{f.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
      <div className={styles.media}>
        {song.faces.length < 2 && (
          <Select label={t('library.lipSync')} prefix={t('library.lipSync')} value={choice(media.faces[0] ?? null)} options={options(song.faces, song.bodies[dancer]!.hasMorph ? t('import.inBody') : undefined)} onChange={(face) => set({ faces: face === NONE ? [] : [Number(face)] })} />
        )}
        <Select label={t('library.camera')} prefix={t('library.camera')} value={media.camera} options={options(song.cameras)} onChange={(camera) => set({ camera })} />
        <StagePick value={media.stage} stages={song.stages} onChange={(stage) => set({ stage })} onPick={(folder) => onPickStage(dancer, folder)} />
        <Tracks sound={media} audio={song.audio} voices={song.audio} lyrics={song.lyrics} onChange={set} onPick={(track) => onPickTrack(dancer, track)} />
      </div>
    </>
  );
}
