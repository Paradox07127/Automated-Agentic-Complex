import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry } from '../../bridge';
import { ROSTER_KEY } from '../../data/roster';
import { shellReason } from '../../domain/errorText';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { previewLookChanged } from '../../features/character/usePreview';

type Layers = CharacterEntry['layers'];
type Shown = Record<string, boolean>;

const change = (shown: Shown) => ({
  hide: Object.keys(shown).filter((id) => !shown[id]),
  show: Object.keys(shown).filter((id) => shown[id]),
});

/** The outfit layers with what this page asked and what the host took applied, and the calls that change them. Each call names only
 *  the layers it changes, so layers of her other appearances keep how they are. */
export function useLayers(ch: CharacterEntry | undefined, current: string, toast: Toast) {
  const qc = useQueryClient();
  // What the host took since the roster layers it was taken over; a roster read since (the menu bar may have changed them) wins.
  const [took, setTook] = useState<{ character: string; shown: Shown; of: Layers }>();
  const [asked, setAsked] = useState<{ character: string; shown: Shown }>();
  const seen = useRef<Layers>(undefined);
  seen.current = ch?.layers;
  const tookNow = took && took.character === ch?.id && took.of === ch?.layers ? took.shown : undefined;
  const askedNow = asked && asked.character === ch?.id ? asked.shown : undefined;
  const layers = (ch?.layers ?? []).map((l) => ({ ...l, visible: askedNow?.[l.id] ?? tookNow?.[l.id] ?? l.visible }));

  /** Drops the asked entries `shown` answered, unless a later click asked otherwise. */
  const answered = (character: string, shown: Shown) =>
    setAsked((a) => (a?.character !== character ? a : { character, shown: Object.fromEntries(Object.entries(a.shown).filter(([id, v]) => shown[id] !== v)) }));
  const send = (shown: Shown, done: string) => {
    const character = current;
    setAsked((a) => ({ character, shown: { ...(a?.character === character ? a.shown : {}), ...shown } }));
    getBridge()
      .avatar.setLayers(character, change(shown))
      .then(
        () => {
          setTook((t) => ({ character, shown: { ...(t?.character === character && t.of === seen.current ? t.shown : {}), ...shown }, of: seen.current }));
          answered(character, shown);
          void qc.invalidateQueries({ queryKey: ROSTER_KEY });
          previewLookChanged();
          toast(done);
        },
        (e: unknown) => {
          answered(character, shown);
          toast(i18next.t('character:layers.failed', { reason: shellReason(e) }), { severity: 'danger' });
        },
      );
  };
  return {
    layers,
    setLayer: (id: string, on: boolean, name: string) => send({ [id]: on }, i18next.t(on ? 'character:layers.shown' : 'character:layers.hidden', { name })),
    showAll: () => send(Object.fromEntries(layers.map((l) => [l.id, true])), i18next.t('character:layers.allShown')),
  };
}
