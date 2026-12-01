import { useState } from 'react';
import { Btn, Dialog, PresetField } from '../../ui';

const PRESETS = [
  { value: '30', label: '30 分钟' },
  { value: '60', label: '1 小时' },
  { value: 'morning', label: '到明早 7 点' },
];

/** 免打扰 › 自定义: the menu's durations again, then any number of minutes agentd takes (1–1440); `minutes` null is 到明早 7 点.
 *  `choice` null is 自定义 with no minutes yet: 开始 waits for them. */
export function QuietDialog({ open, onClose, onStart }: { open: boolean; onClose: () => void; onStart: (minutes: number | null) => void }) {
  const [choice, setChoice] = useState<string | number | null>(90);
  const start = () => {
    onClose();
    onStart(choice === 'morning' ? null : Number(choice));
  };
  return (
    <Dialog
      open={open}
      title="免打扰时长"
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>取消</Btn>
          <Btn variant="primary" disabled={choice === null} disabledReason="先填分钟数" onClick={start}>
            开始免打扰
          </Btn>
        </>
      }
    >
      <PresetField label="免打扰时长" presets={PRESETS} value={choice} min={1} max={1440} int unit="分钟" onChange={setChoice} />
    </Dialog>
  );
}
