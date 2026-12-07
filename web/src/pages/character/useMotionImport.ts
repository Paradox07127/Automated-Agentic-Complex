import { useState } from 'react';
import type { MotionImportResult } from '../../bridge';
import i18next from '../../i18n';
import { motionFormatLabel, motionImportReason } from '../../features/character/labels';

export interface MotionImport {
  running: boolean;
  /** The last result line, gone once the next import starts; null before the first import and after a cancelled one. A failure also carries the reason in words. */
  note: { ok: boolean; text: string; reason?: string } | null;
  run: () => void;
}

/** `character.importMotion` (`call`): one import at a time; `onImported` runs once the avatar is back with the new action. */
export function useMotionImport(call: () => Promise<MotionImportResult>, onImported: () => void): MotionImport {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<MotionImport['note']>(null);
  const run = () => {
    setRunning(true);
    setNote(null);
    call()
      .then(
        (r) => {
          setRunning(false);
          if (r.ok) {
            const n = r.action.warnings.length;
            const opts = { title: r.action.title, format: motionFormatLabel(r.action.format) };
            setNote({ ok: true, text: n ? i18next.t('character:motionImport.doneWithNotes', { ...opts, count: n }) : i18next.t('character:motionImport.done', opts) });
            onImported();
          } else if (r.reason === 'cancelled') setNote(null);
          else {
            const reason = motionImportReason(r.reason, r.detail);
            setNote({ ok: false, text: i18next.t('character:shared.importFailed', { reason }), reason });
          }
        },
        (e: unknown) => {
          setRunning(false);
          const reason = i18next.t((e as { code?: string } | null)?.code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse');
          setNote({ ok: false, text: i18next.t('character:shared.importFailed', { reason }), reason });
        },
      );
  };
  return { running, note, run };
}
