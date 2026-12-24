import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Field, Fold, IconBtn, Select } from '../../ui';
import { MicroLabel, Pop } from '../../ui/game';
import i18next from '../../i18n';
import { length } from './Library';
import { MMD_IGNORED_REASON } from './labels';
import type { MmdImportPlan, MmdScan, MmdSong } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './ImportDialog.module.css';

/** motion_tool's longest motion. */
const MAX_SECONDS = 360;
const NONE = 'none';

/** motion_tool's title rule: 1–64 characters once trimmed. */
const TITLE = 64;
const titleOk = (t: string) => {
  const n = [...t.trim()].length;
  return n >= 1 && n <= TITLE;
};
const cut = (t: string, n: number) => [...t.trim()].slice(0, n).join('').trim();

/** Part of the stored title, unlike the page's ` │ `. */
const PART = ' \u00b7 ';

/** Each dance's title: the song's, and the body's label after it when several are chosen; the song's gives way to the label. */
const itemTitle = (title: string, song: MmdSong, body: number) => {
  if (song.bodies.length === 1) return title.trim();
  const part = PART + cut(song.bodies[body]!.label, TITLE / 2);
  return cut(title, TITLE - [...part].length) + part;
};

/** The offset field: empty is none, else a finite number of seconds; undefined when it does not read. */
export const offsetOf = (text: string): number | null | undefined => {
  if (text.trim() === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
};

const index = (v: string) => (v === NONE ? null : Number(v));
const choice = (i: number | null) => (i === null ? NONE : String(i));
const tooLong = (song: MmdSong, body: number) => song.bodies[body]!.durationS > MAX_SECONDS;

/** What the user chose for one song, as its form holds it. */
interface Draft {
  on: boolean;
  title: string;
  bodies: number[];
  face: string;
  camera: string;
  audio: string;
  offset: string;
}

const draftOf = (song: MmdSong): Draft => {
  const s = song.suggested, long = tooLong(song, s.body);
  return {
    on: !long, title: song.title, bodies: long ? [] : [s.body], face: choice(s.face), camera: choice(s.camera), audio: choice(s.audio),
    offset: s.bgmStartS === null ? '' : String(s.bgmStartS),
  };
};

const itemsOf = (song: MmdSong, d: Draft) => d.bodies.map((body) => ({ body, title: itemTitle(d.title, song, body) }));

/** Why the song cannot be imported as chosen. */
const faultOf = (d: Draft): string | null =>
  d.bodies.length === 0 ? i18next.t('mmd:import.needBody')
    : !titleOk(d.title) ? i18next.t('mmd:import.badName')
      : d.audio !== NONE && offsetOf(d.offset) === undefined ? i18next.t('mmd:import.badOffset') : null;

interface ImportDialogProps {
  token: string;
  scan: MmdScan;
  onImport: (plan: MmdImportPlan) => void;
  onCancel: () => void;
  /** Adds music from anywhere to the `audio` of song `song`; the index of it there, null when none was added. */
  onPickAudio: (song: number) => Promise<number | null>;
}

export function ImportDialog({ token, scan, onImport, onCancel, onPickAudio }: ImportDialogProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [drafts, setDrafts] = useState(() => scan.songs.map(draftOf));
  const [shown, setShown] = useState(0);
  const several = scan.songs.length > 1;
  const change = (at: number, to: Partial<Draft>) => setDrafts((all) => all.map((d, i) => (i === at ? { ...d, ...to } : d)));

  const chosen = scan.songs.flatMap((song, at) => (drafts[at]!.on || !several ? [{ song, at, draft: drafts[at]! }] : []));
  const bad = chosen.map((c) => ({ ...c, why: faultOf(c.draft) })).find((c) => c.why !== null);
  const why = chosen.length === 0 ? t('import.needSong') : bad ? (several ? t('import.fix', { title: bad.draft.title.trim() || bad.song.title, why: bad.why! }) : bad.why) : null;
  const count = chosen.reduce((n, c) => n + c.draft.bodies.length, 0);
  const submit = () =>
    onImport({
      token,
      songs: chosen.map(({ song, at, draft: d }) => ({
        song: at, items: itemsOf(song, d), face: index(d.face), camera: index(d.camera), audio: index(d.audio),
        bgmStartS: d.audio === NONE ? null : offsetOf(d.offset)!, project: d.title.trim(),
      })),
    });
  const form = (at: number) => (
    <SongForm
      key={at}
      song={scan.songs[at]!}
      draft={drafts[at]!}
      onChange={(to) => change(at, to)}
      onPickAudio={() => void onPickAudio(at).then((i) => i !== null && change(at, { audio: String(i) }))}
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
                  const body = song.bodies[d.bodies[0] ?? song.suggested.body]!;
                  const has = [d.camera !== NONE && t('library.camera'), d.audio !== NONE && t('library.music'), (d.face !== NONE || body.hasMorph) && t('library.lipSync')].filter(Boolean);
                  return (
                    <li key={i} className={styles.songRow} data-mmd-song={i} data-shown={shown === i || undefined} data-tone={off ? 'danger' : undefined}>
                      <input type="checkbox" className={styles.box} aria-label={d.title} checked={d.on} disabled={off} onChange={(e) => change(i, { on: e.currentTarget.checked })} />
                      <button type="button" className={styles.open} aria-pressed={shown === i} onClick={() => setShown(i)}>
                        <span className={styles.songName} title={d.title}>{d.title}</span>
                        <span className={styles.has}>{off ? t('import.tooLong', { max: MAX_SECONDS }) : has.join(' · ')}</span>
                        <span className={styles.dur}>{length(body.durationS)}</span>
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
        {scan.ignored.length > 0 && (
          <Fold label={t('import.unused')} count={scan.ignored.length}>
            <ul className={styles.ignored} aria-label={t('import.unused')}>
              {scan.ignored.map((f, i) => (
                <li key={i}>
                  <span className={styles.file} title={f.name}>{f.name}</span>
                  <span className={styles.reason}>{MMD_IGNORED_REASON[f.reason] ?? f.reason}</span>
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
  onPickAudio: () => void;
}

function SongForm({ song, draft, onChange, onPickAudio }: SongFormProps) {
  const { t } = useTranslation('mmd');
  const longId = useId(), songId = useId(), offsetId = useId();
  const toggle = (i: number, on: boolean) => onChange({ bodies: on ? [...draft.bodies, i].sort((a, b) => a - b) : draft.bodies.filter((x) => x !== i) });
  const options = (list: Array<{ name: string }>) => [{ value: NONE, label: t('import.none') }, ...list.map((f, i) => ({ value: String(i), label: f.name }))];
  return (
    <>
      <div className={styles.song}>
        <label className={styles.cap} htmlFor={songId}>{t('import.name')}</label>
        <Field id={songId} label={t('import.name')} value={draft.title} autoComplete="off" spellCheck={false} onChange={(title) => onChange({ title })} />
      </div>
      <fieldset className={styles.group}>
        <legend className={styles.head}>
          {t('import.body')} <MicroLabel>BODY</MicroLabel>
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
      <div className={styles.media}>
        <Select label={t('library.lipSync')} prefix={t('library.lipSync')} value={draft.face} options={options(song.faces)} onChange={(face) => onChange({ face })} />
        <Select label={t('library.camera')} prefix={t('library.camera')} value={draft.camera} options={options(song.cameras)} onChange={(camera) => onChange({ camera })} />
        <div className={styles.audio}>
          <Select label={t('import.audio')} prefix={t('import.audio')} value={draft.audio} options={options(song.audio)} onChange={(audio) => onChange({ audio })} />
          <IconBtn icon="folder" label={t('import.otherAudio')} size="sm" onClick={onPickAudio} />
        </div>
        <div className={styles.offset}>
          <label className={styles.cap} htmlFor={offsetId}>{t('import.offset')}</label>
          <Field id={offsetId} label={t('import.offset')} size="sm" inputMode="decimal" mono value={draft.offset} disabled={draft.audio === NONE} invalid={draft.audio !== NONE && offsetOf(draft.offset) === undefined} suffix={t('import.seconds')} onChange={(offset) => onChange({ offset })} />
        </div>
      </div>
    </>
  );
}
