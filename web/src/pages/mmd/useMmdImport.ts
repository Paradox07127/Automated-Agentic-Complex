import { useEffect, useRef, useState } from 'react';
import { getBridge, type ImportedMotion } from '../../bridge';
import { motionImportReason } from '../../features/character/labels';
import type { MmdImportPlan, MmdScan } from '../../../../protocol/ui-bridge/motion.mts';
import i18next from '../../i18n';
import { shellReason } from '../../domain/errorText';

interface MmdImport {
  running: boolean;
  /** The last result line, gone once the next scan starts; null before the first and after a cancel. */
  note: { ok: boolean; text: string } | null;
  pending: { token: string; scan: MmdScan } | null;
  /** A panel's files or folder, or the files of the drop `{ drop }` names. */
  scan: (from: { folder: boolean } | { drop: string }) => void;
  confirm: (plan: MmdImportPlan) => void;
  cancel: () => void;
  /** Adds music picked anywhere to the pending scan; its index in `pending.scan.audio`, null when none was added. */
  pickAudio: () => Promise<number | null>;
  setMedia: (id: string, media: { bgm: 'pick' | 'none'; bgmStartS: number | null }) => void;
}

const quoted = (actions: ImportedMotion[]) => actions.map((a) => i18next.t('mmd:note.quoted', { title: a.title })).join('');
const importedText = (actions: ImportedMotion[]) => {
  const n = actions.reduce((sum, a) => sum + a.warnings.length, 0);
  const faceless = actions.filter((a) => a.warnings.includes('face_budget'));
  return (n ? i18next.t('mmd:note.importedHints', { titles: quoted(actions), count: n }) : i18next.t('mmd:note.imported', { titles: quoted(actions) }))
    + (faceless.length > 0 ? i18next.t('mmd:note.faceTooLarge', { titles: quoted(faceless) }) : '');
};

/** One scan, import or change of music at a time; `onImported` runs once the avatar is back, with the dances an import added (none after `setMedia`). */
export function useMmdImport(onImported: (added: ImportedMotion[]) => void): MmdImport {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<MmdImport['note']>(null);
  const [pending, setPending] = useState<MmdImport['pending']>(null);
  // Only the latest scan lands: the host drops an older pending one when a new scan starts.
  const scans = useRef(0);
  const scanning = useRef(false);
  const failed = (reason: string, key: 'importFailed' | 'parseFailed' | 'audioFailed') => setNote({ ok: false, text: i18next.t(`mmd:note.${key}`, { reason }) });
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
          failed(shellReason(e), 'parseFailed');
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
          // All imported: what failed after them is the clean-up of the shell's own copy.
          if (r.ok || r.actions.length === plan.items.length) setNote({ ok: true, text: importedText(r.actions) });
          else {
            const reason = motionImportReason(r.reason, r.detail);
            if (r.actions.length === 0) failed(reason, 'importFailed');
            else setNote({ ok: false, text: i18next.t('mmd:note.partial', { titles: quoted(r.actions), stuck: plan.items[r.actions.length]!.title, reason }) });
          }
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

  const pickAudio = async (): Promise<number | null> => {
    const { token } = pending!;
    try {
      const r = await getBridge().mmd.pickScanAudio(token);
      if (r.ok) {
        setPending((p) => (p?.token === token ? { token, scan: r.scan } : p));
        return r.audio;
      }
      if (r.reason !== 'cancelled') failed(motionImportReason(r.reason, r.detail), 'audioFailed');
    } catch (e) {
      failed(shellReason(e), 'audioFailed');
    }
    return null;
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
          failed(shellReason(e), 'audioFailed');
        },
      );
  };

  return { running, note, pending, scan, confirm, cancel, pickAudio, setMedia };
}
