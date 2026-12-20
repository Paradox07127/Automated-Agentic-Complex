import { useState } from 'react';
import { getBridge } from '../../bridge';
import { bridgeFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { motionFormatLabel, motionImportReason } from '../../features/character/labels';

export interface MotionImport {
  running: boolean;
  /** The last result line, gone once the next import starts; null before the first import and after a cancelled one. A failure also carries the reason in words. */
  note: { ok: boolean; text: string; reason?: string } | null;
  run: () => void;
}

/** `character.importMotion`: one import at a time; `onImported` runs once the avatar is back with the new action. */
export function useMotionImport(onImported: () => void): MotionImport {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<MotionImport['note']>(null);
  const run = () => {
    setRunning(true);
    setNote(null);
    getBridge()
      .character.importMotion()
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
          const reason = i18next.t(bridgeFailure(e).code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse');
          setNote({ ok: false, text: i18next.t('character:shared.importFailed', { reason }), reason });
        },
      );
  };
  return { running, note, run };
}
