import { useTranslation } from 'react-i18next';
import { Confirm } from '../../shell/feedback';
import type { MotionLibrary } from './useMotionLibrary';
import dialog from '../../ui/Dialog.module.css';

/** motion_tool's title rule: 1–64 characters once trimmed. */
export const TITLE = 64;
export const titleOk = (t: string) => {
  const n = [...t.trim()].length;
  return n >= 1 && n <= TITLE;
};

export interface Rename { kind: 'rename'; id: string; title: string }
export type MotionEdit = Rename | { kind: 'remove'; id: string };

export function RenameDialog({ edit, onEdit, rename }: { edit: Rename; onEdit: (e: Rename | null) => void; rename: MotionLibrary['rename'] }) {
  const { t } = useTranslation(['features', 'common']);
  const close = () => onEdit(null);
  const saveTitle = (title: string) => {
    if (!titleOk(title)) return;
    close();
    rename(edit.id, title.trim());
  };

  return (
    <Confirm title={t('character.motionEdit.rename')} confirmLabel={t('common:actions.save')} off={titleOk(edit.title) ? null : t('character.motionImport.bad_title')} onCancel={close} onConfirm={() => saveTitle(edit.title)}>
      <label className={dialog.field}>
        {t('character.motionEdit.name')}
        <input
          className={dialog.input}
          value={edit.title}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onEdit({ ...edit, title: e.currentTarget.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveTitle(edit.title);
          }}
        />
      </label>
    </Confirm>
  );
}

export function MotionEditDialog({ edit, removeNote, onEdit, library }: { edit: MotionEdit; removeNote: string; onEdit: (e: MotionEdit | null) => void; library: Pick<MotionLibrary, 'rename' | 'remove'> }) {
  const { t } = useTranslation(['features', 'common']);
  const close = () => onEdit(null);
  if (edit.kind === 'rename') return <RenameDialog edit={edit} onEdit={onEdit} rename={library.rename} />;
  return (
    <Confirm
      danger
      tail="del"
      title={t('character.motionEdit.remove')}
      note={removeNote}
      confirmLabel={t('common:actions.delete')}
      onCancel={close}
      onConfirm={() => {
        close();
        library.remove(edit.id);
      }}
    />
  );
}
