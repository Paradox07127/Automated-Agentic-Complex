import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { ROSTER_KEY } from '../../data/roster';
import { bridgeFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { outfitDone, outfitImportReason } from './labels';

export interface OutfitImport {
  state: 'idle' | 'busy';
  /** `waiting`: the appearance whose mod folder is chosen; none for a new one. */
  run: (waiting?: string) => void;
  remove: (id: string, name: string) => void;
  removing: boolean;
  /** The last import's appearance and its warnings, until `dismiss`. */
  landed: { id: string; name: string; warnings: string[] } | null;
  dismiss: () => void;
}

/**
 * `character.importOutfit`, `outfitFolder` and `removeOutfit` of `character`: one at a time; on success the roster is read again so the appearance list shows the change,
 * then `onImported` gets the new appearance while the page and `character` that started it are still there (`owns` says whether they still are); the import is done when what it returns settles.
 */
export function useOutfitImport(
  toast: Toast,
  character: string,
  onImported: (appearance: { id: string; name: string }, owns: () => boolean) => Promise<unknown>,
): OutfitImport {
  const qc = useQueryClient();
  const [state, setState] = useState<OutfitImport['state']>('idle');
  const now = useRef({ character, onImported, live: true });
  now.current = { ...now.current, character, onImported };
  useEffect(() => {
    now.current.live = true;
    return () => void (now.current.live = false);
  }, []);
  const [removing, setRemoving] = useState(false);
  const [landed, setLanded] = useState<OutfitImport['landed']>(null);
  const [landedOf, setLandedOf] = useState(character);
  if (landedOf !== character) {
    setLandedOf(character);
    setLanded(null);
  }
  const why = (e: unknown) => {
    const { code, detail } = bridgeFailure(e);
    return code === 'not_implemented' ? i18next.t('features:character.notSupported') : code ? outfitImportReason(code, detail ?? undefined) : i18next.t('features:character.rendererNoResponse');
  };
  // An import or remove publishes a new overlay, which the package key of her motion graph names.
  const motionChanged = (of: string) => {
    void qc.invalidateQueries({ queryKey: ['character', 'motion-graph', of] });
    void qc.invalidateQueries({ queryKey: ['character', 'motion-groups', of] });
  };
  const run = (waiting?: string) => {
    const of = character;
    const owns = () => now.current.live && now.current.character === of;
    setState('busy');
    const { character: ops } = getBridge();
    (waiting === undefined ? ops.importOutfit() : ops.outfitFolder(of, waiting))
      .then(
        (r) => {
          if (!r.ok) return setState('idle');
          if (owns()) setLanded({ ...r.appearance, warnings: r.warnings });
          toast(outfitDone(r.appearance.name, r.warnings), r.warnings.length > 0 ? { severity: 'warning' } : undefined);
          motionChanged(of);
          void qc.invalidateQueries({ queryKey: ROSTER_KEY })
            .then(() => (owns() ? now.current.onImported(r.appearance, owns) : undefined))
            .finally(() => setState('idle'));
        },
        (e: unknown) => {
          setState('idle');
          toast(i18next.t('character:outfitImport.failed', { reason: why(e) }), { severity: 'danger' });
        },
      );
  };
  const remove = (id: string, name: string) => {
    setRemoving(true);
    getBridge()
      .character.removeOutfit(character, id)
      .then(
        () => {
          setRemoving(false);
          setLanded((l) => (l?.id === id ? null : l));
          toast(i18next.t('character:outfitImport.removed', { name }));
          void qc.invalidateQueries({ queryKey: ROSTER_KEY });
          motionChanged(character);
        },
        (e: unknown) => {
          setRemoving(false);
          toast(i18next.t('character:outfitImport.removeFailed', { reason: why(e) }), { severity: 'danger' });
        },
      );
  };
  return { state, run, remove, removing, landed, dismiss: () => setLanded(null) };
}
