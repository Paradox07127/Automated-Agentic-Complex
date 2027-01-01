import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { DanceMark } from '../../../../protocol/ui-bridge/motion.mts';
import { minSec } from '../../domain/time';
import { TITLE } from '../../features/character/MotionEditDialog';
import { Confirm } from '../../shell/feedback';
import dialog from '../../ui/Dialog.module.css';
import type { TimeView } from './useTimeView';
import styles from './Deck.module.css';

/** The user's flags on the bar: a click goes there. */
export function Marks({ marks, view, off, onGo, onMenu }: { marks: DanceMark[]; view: TimeView; off: string | undefined; onGo: (at: number) => void; onMenu: (mark: DanceMark, at: { x: number; y: number }) => void }) {
  return marks.filter((m) => m.t >= view.from && m.t <= view.from + view.span).map((m) => (
    <button
      key={m.t}
      type="button"
      className={styles.mark}
      style={{ '--f': (m.t - view.from) / view.span } as CSSProperties}
      tabIndex={-1}
      aria-label={m.name || minSec(m.t)}
      title={[m.name ? `${m.name}  ${minSec(m.t)}` : minSec(m.t), off].filter(Boolean).join('\n')}
      disabled={off !== undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => onGo(m.t)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onMenu(m, { x: e.clientX, y: e.clientY });
      }}
    />
  ));
}

export function MarkName({ mark, onClose, onName }: { mark: DanceMark; onClose: () => void; onName: (name: string) => void }) {
  const { t } = useTranslation(['mmd', 'common']);
  const [name, setName] = useState(mark.name);
  const cut = (to: string) => setName([...to].slice(0, TITLE).join(''));
  const save = () => onName(name.trim());
  return (
    <Confirm title={t('timeline.markRename')} confirmLabel={t('common:actions.save')} onCancel={onClose} onConfirm={save}>
      <label className={dialog.field}>
        {t('timeline.markName')}
        <input className={dialog.input} value={name} autoComplete="off" spellCheck={false} onChange={(e) => ((e.nativeEvent as InputEvent).isComposing ? setName : cut)(e.currentTarget.value)} onCompositionEnd={(e) => cut(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && save()} />
      </label>
    </Confirm>
  );
}
