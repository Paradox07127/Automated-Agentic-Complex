// 换音源：给一支舞换一个音频或去掉音源，带音乐偏移；mmd.setMedia 在选择音频时打开文件面板。
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry } from '../../bridge';
import { Btn, Dialog } from '../../ui';
import { GameSeg } from '../../ui/game';
import dialog from '../../ui/Dialog.module.css';
import styles from './ImportDialog.module.css';

export interface MediaDialogProps {
  entry: MmdEntry;
  onSave: (media: { bgm: 'pick' | 'none'; bgmStartS: number | null }) => void;
  onCancel: () => void;
}

export function MediaDialog({ entry, onSave, onCancel }: MediaDialogProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [bgm, setBgm] = useState<'pick' | 'none'>('pick');
  const [offset, setOffset] = useState('');
  const n = offset.trim() === '' ? null : Number(offset);
  const bad = bgm === 'pick' && n !== null && !Number.isFinite(n);
  return (
    <Dialog
      open
      title={t('inspector.changeAudio')}
      onClose={onCancel}
      keepOnScrim
      footer={
        <>
          <Btn variant="secondary" onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="primary" disabled={bad} disabledReason={t('import.badOffset')} onClick={() => onSave({ bgm, bgmStartS: bgm === 'pick' ? n : null })}>
            {t(bgm === 'pick' ? 'media.pickAudio' : 'media.removeAudio')}
          </Btn>
        </>
      }
    >
      <div className={styles.form} data-mmd-media={entry.id}>
        <GameSeg
          label={t('import.audio')}
          value={bgm}
          options={[
            { value: 'pick', label: t('media.newAudio') },
            { value: 'none', label: t('media.noAudio'), disabled: !entry.hasBgm, title: t('media.noBgm') },
          ]}
          onChange={(v) => setBgm(v as 'pick' | 'none')}
        />
        <label className={styles.offset}>
          {t('import.offset')}
          <input className={dialog.input} inputMode="decimal" aria-label={t('import.offset')} value={offset} placeholder="0" disabled={bgm === 'none'} aria-invalid={bad}
            onChange={(e) => setOffset(e.currentTarget.value)} />
          {t('import.seconds')}
        </label>
      </div>
    </Dialog>
  );
}
