import { useEffect, useRef, useState } from 'react';
import { getBridge, type ImportedMotion } from '../../bridge';
import { motionImportReason, rawReason } from '../../features/character/labels';
import type { MmdImportPlan, MmdMedia, MmdScan } from '../../../../protocol/ui-bridge/motion.mts';
import i18next from '../../i18n';
import { shellReason } from '../../domain/errorText';

/** Dances left out for one reason: `raw` is the tool's own text. */
interface Missed { text: string; raw: string | undefined }

export interface ImportNote { ok: boolean; text: string; missed?: Missed[] }

interface MmdImport {
  running: boolean;
  /** The last result, gone once the next scan starts; null before the first and after a cancel. */
  note: ImportNote | null;
  pending: { token: string; scan: MmdScan } | null;
  /** A panel's files or folder, or the files of the drop `{ drop }` names. */
  scan: (from: { folder: boolean } | { drop: string }) => void;
  confirm: (plan: MmdImportPlan) => void;
  cancel: () => void;
  /** Ends the import running now; the dances it has made stay. */
  stop: () => void;
  stopping: boolean;
  /** Adds music picked anywhere to the pending scan; its index in the song's `audio`, null when none was added. */
  pickAudio: (song: number) => Promise<number | null>;
  /** Music picked anywhere, for `setMedia`; null when none was picked. */
  pickMedia: () => Promise<{ file: string; name: string } | null>;
  setMedia: (id: string, media: MmdMedia) => Promise<unknown>;
}

/** Dances named in a line; more are counted. */
const NAMED = 3;

const quoted = (actions: { title: string }[]) => actions.map((a) => i18next.t('mmd:note.quoted', { title: a.title })).join('');
const importedText = (actions: ImportedMotion[]) => {
  const n = actions.reduce((sum, a) => sum + a.warnings.length, 0);
  const faceless = actions.filter((a) => a.warnings.includes('face_budget'));
  if (actions.length > NAMED) return i18next.t('mmd:note.importedCount', { count: actions.length });
  return (n ? i18next.t('mmd:note.importedHints', { titles: quoted(actions), count: n }) : i18next.t('mmd:note.imported', { titles: quoted(actions) }))
    + (faceless.length > 0 ? i18next.t('mmd:note.faceTooLarge', { titles: quoted(faceless) }) : '');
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

/** One scan, import or change of music at a time; `onImported` runs once the avatar is back, with the dances an import added (none after `setMedia`, which ends
 *  when it does). */
export function useMmdImport(onImported: (added: ImportedMotion[]) => unknown): MmdImport {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<MmdImport['note']>(null);
  const [pending, setPending] = useState<MmdImport['pending']>(null);
  // Only the latest scan lands: the host drops an older pending one when a new scan starts.
  const scans = useRef(0);
  const scanning = useRef(false);
  const [stopping, setStopping] = useState(false);
  const failed = (reason: string, key: 'importFailed' | 'parseFailed' | 'audioFailed', raw?: string) =>
    setNote({ ok: false, text: i18next.t(`mmd:note.${key}`, { reason }), ...(raw !== undefined && { missed: [{ text: '', raw }] }) });
  const refused = (r: { reason: string; detail?: string }, key: 'importFailed' | 'parseFailed' | 'audioFailed') => {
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
          if (r.ok) setPending({ token: r.token, scan: r.scan });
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

  const confirm = (plan: MmdImportPlan) => {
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
          const [only] = r.failed;
          if (only && r.failed.length === 1 && r.actions.length === 0 && r.left === 0) return refused(only, 'importFailed');
          setNote({
            ok: r.failed.length === 0 && r.left === 0,
            text: [
              r.actions.length > 0 && importedText(r.actions),
              r.failed.length > 0 && i18next.t('mmd:note.missed', { count: r.failed.length }),
              r.left > 0 && i18next.t('mmd:note.stopped', { count: r.left }),
            ].filter(Boolean).join(i18next.t('mmd:note.join')),
            missed: missedOf(r.failed),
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

  const pickAudio = async (song: number): Promise<number | null> => {
    const { token } = pending!;
    try {
      const r = await getBridge().mmd.pickScanAudio(token, song);
      if (r.ok) {
        setPending((p) => (p?.token === token ? { token, scan: r.scan } : p));
        return r.audio;
      }
      if (r.reason !== 'cancelled') refused(r, 'audioFailed');
    } catch (e) {
      failed(shellReason(e), 'audioFailed');
    }
    return null;
  };

  const pickMedia = async () => {
    try {
      const r = await getBridge().mmd.pickMedia();
      if (r.ok) return { file: r.file, name: r.name };
      if (r.reason !== 'cancelled') refused(r, 'audioFailed');
    } catch (e) {
      failed(shellReason(e), 'audioFailed');
    }
    return null;
  };

  const setMedia = (id: string, media: MmdMedia) => {
    setRunning(true);
    setNote(null);
    return getBridge()
      .mmd.setMedia(id, media)
      .then(
        (r) => {
          setRunning(false);
          if (r.ok) {
            setNote({ ok: true, text: i18next.t(media.bgm === null ? 'mmd:note.audioRemoved' : 'mmd:note.audioChanged', { title: r.action.title }) });
            return onImported([]);
          }
          if (r.reason !== 'cancelled') refused(r, 'audioFailed');
        },
        (e: unknown) => {
          setRunning(false);
          failed(shellReason(e), 'audioFailed');
        },
      );
  };

  return { running, note, pending, scan, confirm, cancel, stop, stopping, pickAudio, pickMedia, setMedia };
}
