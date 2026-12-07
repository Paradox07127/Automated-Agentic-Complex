import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog, PresetField } from '../../ui';

/** 免打扰 › 自定义: the menu's durations again, then any number of minutes agentd takes (1–1440); `minutes` null is 到明早 7 点.
 *  `choice` null is 自定义 with no minutes yet: 开始 waits for them. */
export function QuietDialog({ open, onClose, onStart }: { open: boolean; onClose: () => void; onStart: (minutes: number | null) => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const [choice, setChoice] = useState<string | number | null>(90);
  const presets = [
    { value: '30', label: t('dnd.min30') },
    { value: '60', label: t('dnd.hour1') },
    { value: 'morning', label: t('dnd.morning') },
  ];
  const start = () => {
    onClose();
    onStart(choice === 'morning' ? null : Number(choice));
  };
  return (
    <Dialog
      open={open}
      title={t('dnd.dialogTitle')}
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>{t('common:actions.cancel')}</Btn>
          <Btn variant="primary" disabled={choice === null} disabledReason={t('dnd.needMinutes')} onClick={start}>
            {t('dnd.start')}
          </Btn>
        </>
      }
    >
      <PresetField label={t('dnd.dialogTitle')} presets={presets} value={choice} min={1} max={1440} int unit={t('dnd.minutes')} onChange={setChoice} />
    </Dialog>
  );
}
