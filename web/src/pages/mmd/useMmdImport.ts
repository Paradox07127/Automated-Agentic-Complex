import { useEffect, useRef, useState } from 'react';
import { getBridge, type ImportedMotion } from '../../bridge';
import type { MotionImport } from '../character/useMotionImport';
import { motionImportReason } from '../../features/character/labels';
import type { MmdImportPlan, MmdScan } from '../../../../protocol/ui-bridge/motion.mts';
import i18next from '../../i18n';
import { refusal } from './labels';

interface MmdImport {
  /** Scanning, importing or changing a dance's music. */
  running: boolean;
  /** The last result line, gone once the next scan starts; null before the first and after a cancel. */
  note: MotionImport['note'];
  /** The scan waiting for the user's choices. */
  pending: { token: string; scan: MmdScan } | null;
  /** A panel's files or folder, or the files of the drop `{ drop }` names. */
  scan: (from: { folder: boolean } | { drop: string }) => void;
  /** Imports the pending scan by `plan`. */
  confirm: (plan: MmdImportPlan) => void;
  /** Drops the pending scan. */
  cancel: () => void;
  /** Adds music picked anywhere to the pending scan; its index in `pending.scan.audio`, null when none was added. */
  pickAudio: () => Promise<number | null>;
  setMedia: (id: string, media: { bgm: 'pick' | 'none'; bgmStartS: number | null }) => void;
}

const quoted = (actions: ImportedMotion[]) => actions.map((a) => i18next.t('mmd:note.quoted', { title: a.title })).join('');
const importedText = (actions: ImportedMotion[]) => {
  const n = actions.reduce((sum, a) => sum + a.warnings.length, 0);
  return n ? i18next.t('mmd:note.importedHints', { titles: quoted(actions), count: n }) : i18next.t('mmd:note.imported', { titles: quoted(actions) });
};

type Fail = 'importFailed' | 'parseFailed' | 'audioFailed';

/** `mmd.scan`, then `mmd.pickScanAudio`, `mmd.importScan` of the choices or `mmd.dropScan`; `mmd.setMedia`. One at a time; `onImported` runs once the
 *  avatar is back with a new dance, with the dances an import added (none after `mmd.setMedia`). */
export function useMmdImport(onImported: (added: ImportedMotion[]) => void): MmdImport {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<MmdImport['note']>(null);
  const [pending, setPending] = useState<MmdImport['pending']>(null);
  // Only the latest scan lands: the host drops an older pending one when a new scan starts.
  const scans = useRef(0);
  const scanning = useRef(false);
  const failed = (reason: string, key: Fail = 'importFailed') => setNote({ ok: false, text: i18next.t(`mmd:note.${key}`, { reason }), reason });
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
          else if (r.reason !== 'cancelled') failed(motionImportReason(r.reason, r.detail), 'parseFailed');
        },
        (e: unknown) => {
          if (n !== scans.current) return;
          scanning.current = false;
          setRunning(false);
          failed(refusal(e), 'parseFailed');
        },
      );
  };

  const confirm = (plan: MmdImportPlan) => {
    setPending(null);
    setRunning(true);
    getBridge()
      .mmd.importScan(plan)
      .then(
        (r) => {
          setRunning(false);
          if (r.actions.length > 0) onImported(r.actions);
          if (r.ok) setNote({ ok: true, text: importedText(r.actions) });
          else {
            const reason = motionImportReason(r.reason, r.detail);
            const stuck = plan.items[r.actions.length]?.title;
            if (r.actions.length === 0) failed(reason);
            else setNote({ ok: false, text: i18next.t('mmd:note.partial', { titles: quoted(r.actions), stuck: String(stuck), reason }), reason });
          }
        },
        (e: unknown) => {
          setRunning(false);
          failed(refusal(e));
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

  const pickAudio = (): Promise<number | null> => {
    const was = pending;
    if (!was) return Promise.resolve(null);
    return getBridge()
      .mmd.pickScanAudio(was.token)
      .then(
        (r) => {
          if (r.ok) {
            setPending((p) => (p?.token === was.token ? { token: p.token, scan: r.scan } : p));
            return r.audio;
          }
          if (r.reason !== 'cancelled') failed(motionImportReason(r.reason, r.detail), 'audioFailed');
          return null;
        },
        (e: unknown) => {
          failed(refusal(e), 'audioFailed');
          return null;
        },
      );
  };

  const setMedia = (id: string, media: { bgm: 'pick' | 'none'; bgmStartS: number | null }) => {
    setRunning(true);
    setNote(null);
    getBridge()
      .mmd.setMedia(id, media)
      .then(
        (r) => {
          setRunning(false);
          if (r.ok) {
            setNote({ ok: true, text: i18next.t(media.bgm === 'pick' ? 'mmd:note.audioChanged' : 'mmd:note.audioRemoved', { title: r.action.title }) });
            onImported([]);
          } else if (r.reason !== 'cancelled') failed(motionImportReason(r.reason, r.detail), 'audioFailed');
        },
        (e: unknown) => {
          setRunning(false);
          failed(refusal(e), 'audioFailed');
        },
      );
  };

  return { running, note, pending, scan, confirm, cancel, pickAudio, setMedia };
}
