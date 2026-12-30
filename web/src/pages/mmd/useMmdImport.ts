import { useEffect, useRef, useState } from 'react';
import { getBridge, type ImportedMotion } from '../../bridge';
import { motionImportReason, rawReason } from '../../features/character/labels';
import { leftOutGroups } from '../character/importText';
import type { MmdImportPlan, MmdMedia, MmdScan } from '../../../../protocol/ui-bridge/motion.mts';
import i18next from '../../i18n';
import { shellReason } from '../../domain/errorText';
import { toast } from '../../shell/toast';

/** Dances left out for one reason: `raw` is the tool's own text. */
interface Missed { text: string; raw: string | undefined }

/** `pictures`: those a stage goes without, by name. */
export interface ImportNote { ok: boolean; text: string; missed?: Missed[]; pictures?: string }

interface MmdImport {
  running: boolean;
  /** The last result, gone once the next scan starts; null before the first and after a cancel. */
  note: ImportNote | null;
  pending: { token: string; scan: MmdScan; folder: string | null } | null;
  /** A panel's files or folder, or the files of the drop `{ drop }` names. */
  scan: (from: { folder: boolean } | { drop: string }) => void;
  /** The dances imported go into the list named `list` as well, a new one unless there is one. */
  confirm: (plan: MmdImportPlan, list: string | null) => void;
  cancel: () => void;
  /** Ends the import running now; the dances it has made stay. */
  stop: () => void;
  stopping: boolean;
  /** Adds music or lyrics picked anywhere to the pending scan; the index in the song's `audio` or `lyrics`, null when none was added. */
  pickFile: (song: number, kind: 'audio' | 'lyrics') => Promise<number | null>;
  /** Music or lyrics picked anywhere, for `setMedia`; null when none was picked. */
  pickMedia: (kind: 'audio' | 'lyrics') => Promise<{ file: string; name: string } | null>;
  /** Adds the stages in what is picked anywhere to the pending scan; the index of the one to choose in the song's `stages`, null when none was added. */
  pickScanStage: (song: number, folder: boolean) => Promise<number | null>;
  /** The stages in what is picked anywhere, for `setMedia`, the one to choose first. */
  pickStage: (folder: boolean) => Promise<{ file: string; name: string }[]>;
  setMedia: (id: string, media: MmdMedia) => Promise<unknown>;
}

type NoteKey = 'importFailed' | 'parseFailed' | 'audioFailed' | 'mediaFailed';

/** Dances named in a line; more are counted. */
const NAMED = 3;

const quoted = (actions: { title: string }[]) => actions.map((a) => i18next.t('mmd:note.quoted', { title: a.title })).join('');
/** `actions` named in a line, and more only told of. */
const some = (actions: ImportedMotion[]) => quoted(actions.slice(0, NAMED)) + (actions.length > NAMED ? '…' : '');

/** The pictures the stages of `actions` go without: a sentence, and their names; nothing when they have them all. */
const lostPictures = (actions: ImportedMotion[]) => {
  const plain = actions.filter((a) => a.stageLeftOut?.length), codes = [...new Set(plain.flatMap((a) => a.stageLeftOut!))];
  return codes.length > 0 && {
    said: i18next.t('mmd:note.stagePictures', { titles: some(plain), count: codes.length }),
    pictures: leftOutGroups(codes).map(({ what, names }) => i18next.t('mmd:note.missedNames', { titles: what, reason: names })).join('\n'),
  };
};

/** The fonts the lyrics of `actions` go without: a sentence that names them. */
const lostFonts = (actions: ImportedMotion[]) => {
  const plain = actions.filter((a) => a.fontsMissing?.length), fonts = [...new Set(plain.flatMap((a) => a.fontsMissing!))];
  return fonts.length === 0 ? '' : i18next.t('mmd:note.lyricsFonts', { titles: some(plain), fonts: fonts.slice(0, NAMED).join(' / ') + (fonts.length > NAMED ? '…' : '') });
};

const importedText = (actions: ImportedMotion[]) => {
  const n = actions.reduce((sum, a) => sum + a.warnings.length, 0);
  const bare = actions.filter((a) => a.stageError !== undefined);
  const stageless = bare.length === 0 ? '' : i18next.t('mmd:note.stageUnreadable', { titles: some(bare) });
  if (actions.length > NAMED) return i18next.t('mmd:note.importedCount', { count: actions.length }) + stageless;
  return (n ? i18next.t('mmd:note.importedHints', { titles: quoted(actions), count: n }) : i18next.t('mmd:note.imported', { titles: quoted(actions) })) + stageless;
};

/** The failures of an import by reason and the tool's text: a full library leaves many dances out for one. */
const missedOf = (failed: { title: string; reason: string; detail: string }[]): Missed[] => {
  const by = new Map<string, { titles: { title: string }[]; reason: string; raw: string | undefined }>();
  for (const { title, reason, detail } of failed) {
    const words = motionImportReason(reason, detail), raw = rawReason(reason, detail, words);
    const one = by.get(`${words}\n${raw}`) ?? { titles: [], reason: words, raw };
    one.titles.push({ title });
    by.set(`${words}\n${raw}`, one);
  }
  return [...by.values()].map(({ titles, reason, raw }) => ({ text: i18next.t('mmd:note.missedNames', { titles: quoted(titles), reason }), raw }));
};

/** One scan, import or change of a dance's files at a time; `onImported` runs once the avatar is back, with the dances an import added (none after `setMedia`, which ends
 *  when it does). */
/** `changed`: the dance whose files were changed, with nothing added. */
export function useMmdImport(onImported: (added: ImportedMotion[], changed?: string) => unknown): MmdImport {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<MmdImport['note']>(null);
  const [pending, setPending] = useState<MmdImport['pending']>(null);
  // Only the latest scan lands: the host drops an older pending one when a new scan starts.
  const scans = useRef(0);
  const scanning = useRef(false);
  const [stopping, setStopping] = useState(false);
  const failed = (reason: string, key: NoteKey, raw?: string) =>
    setNote({ ok: false, text: i18next.t(`mmd:note.${key}`, { reason }), ...(raw !== undefined && { missed: [{ text: '', raw }] }) });
  const refused = (r: { reason: string; detail?: string }, key: NoteKey) => {
    const words = motionImportReason(r.reason, r.detail);
    failed(words, key, rawReason(r.reason, r.detail, words));
  };
  // The host keeps a pending scan's unpacked files until it is dropped: a page gone drops its own.
  const live = useRef(true);
  const held = useRef(pending);
  held.current = pending;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      if (held.current) void getBridge().mmd.dropScan(held.current.token);
    };
  }, []);

  const scan = (from: { folder: boolean } | { drop: string }) => {
    const n = ++scans.current;
    scanning.current = true;
    setRunning(true);
    setNote(null);
    setPending(null);
    getBridge()
      .mmd.scan(from)
      .then(
        (r) => {
          if (n !== scans.current || !live.current) {
            if (r.ok) void getBridge().mmd.dropScan(r.token);
            return;
          }
          scanning.current = false;
          setRunning(false);
          if (r.ok) setPending({ token: r.token, scan: r.scan, folder: r.folder });
          else if (r.reason !== 'cancelled') refused(r, 'parseFailed');
        },
        (e: unknown) => {
          if (n !== scans.current) return;
          scanning.current = false;
          setRunning(false);
          failed(shellReason(e), 'parseFailed');
        },
      );
  };

  const collect = async (name: string, ids: string[]) => {
    const { dances } = getBridge(), list = (await dances.get()).lists.find((l) => l.name === name);
    await dances.change(list ? { op: 'add', to: list.id, ids } : { op: 'create', id: crypto.randomUUID(), name, ids });
  };

  const confirm = (plan: MmdImportPlan, list: string | null) => {
    setPending(null);
    setRunning(true);
    setStopping(false);
    getBridge()
      .mmd.importScan(plan)
      .then(
        (r) => {
          setRunning(false);
          if (!r.ok) return refused(r, 'importFailed');
          if (r.actions.length > 0) onImported(r.actions);
          if (list !== null && r.actions.length > 0)
            collect(list, r.actions.map((a) => a.id)).catch((e: unknown) => toast(i18next.t('mmd:shelf.saveFailed', { reason: shellReason(e) }), { severity: 'danger' }));
          const [only] = r.failed;
          if (only && r.failed.length === 1 && r.actions.length === 0 && r.left === 0) return refused(only, 'importFailed');
          const lost = lostPictures(r.actions);
          setNote({
            ok: r.failed.length === 0 && r.left === 0,
            text: [
              r.actions.length > 0 && importedText(r.actions) + (lost ? lost.said : '') + lostFonts(r.actions),
              r.failed.length > 0 && i18next.t('mmd:note.missed', { count: r.failed.length }),
              r.left > 0 && i18next.t('mmd:note.stopped', { count: r.left }),
            ].filter(Boolean).join(i18next.t('mmd:note.join')),
            missed: r.failed.length > 0 ? missedOf(r.failed) : [...new Set(r.actions.flatMap((a) => a.stageError ?? []))].slice(0, 1).map((raw) => ({ text: '', raw })),
            ...(lost && { pictures: lost.pictures }),
          });
        },
        (e: unknown) => {
          setRunning(false);
          failed(shellReason(e), 'importFailed');
        },
      );
  };

  const cancel = () => {
    if (pending) void getBridge().mmd.dropScan(pending.token);
    // A scan still running lands nowhere.
    ++scans.current;
    if (scanning.current) {
      scanning.current = false;
      setRunning(false);
    }
    setPending(null);
  };

  const stop = () => {
    setStopping(true);
    void getBridge().mmd.stopImport();
  };

  const pickFile = async (song: number, kind: 'audio' | 'lyrics'): Promise<number | null> => {
    const { token } = pending!;
    try {
      const r = await getBridge().mmd.pickScanFile(token, song, kind);
      if (r.ok) {
        setPending((p) => (p?.token === token ? { ...p, scan: r.scan } : p));
        return r.at;
      }
      if (r.reason !== 'cancelled') refused(r, 'audioFailed');
    } catch (e) {
      failed(shellReason(e), 'audioFailed');
    }
    return null;
  };

  const pickMedia = async (kind: 'audio' | 'lyrics') => {
    try {
      const r = await getBridge().mmd.pickMedia(kind);
      if (r.ok) return { file: r.file, name: r.name };
      if (r.reason !== 'cancelled') refused(r, 'audioFailed');
    } catch (e) {
      failed(shellReason(e), 'audioFailed');
    }
    return null;
  };

  /** `pick`'s answer, or null after a notice over the open dialog of why there is none. */
  const stageOf = async <T extends { ok: true }>(pick: Promise<T | { ok: false; reason: string; detail?: string }>): Promise<T | null> => {
    const r = await pick.catch((e: unknown) => ({ ok: false as const, reason: 'failed', detail: shellReason(e) }));
    if (r.ok) return r;
    if (r.reason !== 'cancelled') toast(motionImportReason(r.reason, r.detail), { severity: 'danger' });
    return null;
  };

  const pickScanStage = async (song: number, folder: boolean): Promise<number | null> => {
    const { token } = pending!;
    const r = await stageOf(getBridge().mmd.pickScanStage(token, song, folder));
    if (r) setPending((p) => (p?.token === token ? { ...p, scan: r.scan } : p));
    return r && r.stage;
  };

  const pickStage = async (folder: boolean) => (await stageOf(getBridge().mmd.pickStage(folder)))?.stages ?? [];

  const setMedia = (id: string, media: MmdMedia) => {
    setRunning(true);
    setNote(null);
    return getBridge()
      .mmd.setMedia(id, media)
      .then(
        (r) => {
          setRunning(false);
          if (r.ok) {
            const lost = lostPictures([r.action]);
            setNote({ ok: true, text: i18next.t('mmd:note.mediaSaved', { title: r.action.title }) + (lost ? lost.said : '') + lostFonts([r.action]), ...(lost && { pictures: lost.pictures }) });
            return onImported([], id);
          }
          if (r.reason !== 'cancelled') refused(r, 'mediaFailed');
        },
        (e: unknown) => {
          setRunning(false);
          failed(shellReason(e), 'mediaFailed');
        },
      );
  };

  return { running, note, pending, scan, confirm, cancel, stop, stopping, pickFile, pickMedia, pickScanStage, pickStage, setMedia };
}
