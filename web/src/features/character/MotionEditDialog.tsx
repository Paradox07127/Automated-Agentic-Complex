// 改名 and 删除 of an imported motion, on the 导入 pane and the MMD page.
import { useTranslation } from 'react-i18next';
import { Btn, Dialog } from '../../ui';
import type { MotionLibrary } from './useMotionLibrary';
import dialog from '../../ui/Dialog.module.css';

/** motion_tool's title rule: 1–64 characters once trimmed. */
const titleOk = (t: string) => {
  const n = [...t.trim()].length;
  return n >= 1 && n <= 64;
};

export type MotionEdit = { kind: 'rename'; id: string; title: string } | { kind: 'remove'; id: string };

/** 改名 or 删除动作 of an imported motion; `removeNote` says what the delete takes away. */
export function MotionEditDialog({ edit, removeNote, onEdit, library }: { edit: MotionEdit; removeNote: string; onEdit: (e: MotionEdit | null) => void; library: MotionLibrary }) {
  const { t } = useTranslation(['features', 'common']);
  const close = () => onEdit(null);
  const saveTitle = (title: string) => {
    if (!titleOk(title)) return;
    close();
    library.rename(edit.id, title.trim());
  };

  if (edit.kind === 'rename')
    return (
      <Dialog
        open
        title={t('character.motionEdit.rename')}
        onClose={close}
        footer={
          <>
            <Btn variant="secondary" tail="close" onClick={close}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn variant="primary" disabled={!titleOk(edit.title)} disabledReason={t('character.motionImport.bad_title')} onClick={() => saveTitle(edit.title)}>
              {t('common:actions.save')}
            </Btn>
          </>
        }
      >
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
      </Dialog>
    );
  return (
    <Dialog
      open
      danger
      title={t('character.motionEdit.remove')}
      onClose={close}
      footer={
        <>
          <Btn variant="secondary" tail="close" onClick={close}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn
            variant="danger"
            tail="del"
            onClick={() => {
              close();
              library.remove(edit.id);
            }}
          >
            {t('common:actions.delete')}
          </Btn>
        </>
      }
    >
      <p>{removeNote}</p>
    </Dialog>
  );
}
