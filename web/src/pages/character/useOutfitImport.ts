import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { ROSTER_KEY } from '../../data/roster';
import { bridgeFailure, shellReason } from '../../domain/errorText';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { outfitDone, outfitImportReason } from './labels';

export interface OutfitImport {
  state: 'idle' | 'busy';
  /** Asks for the mod folder of the appearance `waiting`. */
  run: (waiting: string) => void;
  remove: (id: string, name: string) => void;
  removing: boolean;
}

/** An appearance just imported for `character`, and what of the mod it left out. */
export interface NewOutfit { id: string; name: string; warnings: string[]; character: string }

/**
 * `character.outfitFolder` and `removeOutfit` of `character`: one at a time; on success the roster is read again so the appearance list shows the change,
 * then `onImported` gets the appearance while the page and `character` that started it are still there.
 */
export function useOutfitImport(
  toast: Toast,
  character: string,
  onImported: (outfit: NewOutfit) => void,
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
  const why = (e: unknown) => {
    const { code, detail } = bridgeFailure(e);
    return code && code !== 'not_implemented' ? outfitImportReason(code, detail ?? undefined) : shellReason(e);
  };
  // An import or remove publishes a new overlay, which the package key of her motion graph names.
  const motionChanged = (of: string) => {
    void qc.invalidateQueries({ queryKey: ['character', 'motion-graph', of] });
    void qc.invalidateQueries({ queryKey: ['character', 'motion-groups', of] });
  };
  const run = (waiting: string) => {
    const of = character;
    setState('busy');
    getBridge().character.outfitFolder(of, waiting)
      .then(
        (r) => {
          if (!r.ok) return setState('idle');
          toast(outfitDone(r.appearance.name, r.warnings), r.warnings.length > 0 ? { severity: 'warning' } : undefined);
          motionChanged(of);
          void qc.invalidateQueries({ queryKey: ROSTER_KEY })
            .then(() => now.current.live && now.current.character === of && now.current.onImported({ ...r.appearance, warnings: r.warnings, character: of }))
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
  return { state, run, remove, removing };
}
