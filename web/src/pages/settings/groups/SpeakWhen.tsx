import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { GameSeg } from '../../../ui/game';
import { optionsOf } from '../native';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { QuietHoursRow, useProactiveSettings } from './SpeakCompanion';

const ASKED = 'asked';

/** One question over 主动发言 and 主动交互频率: 仅响应对话 writes the first off, a level keeps it on. */
export function ProactiveRows() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, hl, agentdOff, goRow, native } = useSettings();
  const disabled = ro || agentdOff;
  const ps = useProactiveSettings();
  const c = useControls();
  const title = labelOf('speakWhen');
  const nameOf = (id: string) => (id === 'speakUp' ? t('speakWhen.speakUp') : labelOf(id));
  const level = model.value('proactive');
  const speakUp = model.value('speakUp');
  const read = speakUp !== undefined;
  const chosen = speakUp ? String(level) : ASKED;
  // Once the choice is read, a link to 免打扰时段 while it is not shown lands on this row.
  const childrenGone = read && (chosen === ASKED || ps.failed || agentdOff);
  useEffect(() => {
    if (hl === 'quiet_hours' && childrenGone) goRow('speakWhen');
  }, [hl, childrenGone, goRow]);

  // One pick at a time. The control stays on meanwhile: turning it off would drop the keyboard's focus.
  const saving = useRef(false);
  const pick = async (value: string) => {
    if (saving.current || value === chosen) return;
    saving.current = true;
    try {
      const on = value !== ASKED;
      const changes: Record<string, boolean | string> = speakUp === on ? {} : { speakUp: on };
      if (on && level !== value) changes.proactive = value;
      await model.save(changes, Object.keys(changes).map(nameOf).join(t('shared.listSep')));
    } finally {
      saving.current = false;
    }
  };

  return (
    <>
      <SetRow
        id="speakWhen"
        title={title}
        desc={!read ? undefined : chosen === ASKED ? t('speakWhen.descAsked') : t('speakWhen.descActive')}
        info={t('speakWhen.info', { mute: labelOf('mute') })}
        disabled={disabled}
        disabledReason={t('speakWhen.readOnly')}
        control={
          read ? (
            <GameSeg
              label={title}
              value={chosen}
              options={[{ value: ASKED, label: t('speakWhen.asked') }, ...optionsOf(native?.rows.proactive)]}
              disabled={disabled}
              onChange={(v) => void pick(v)}
            />
          ) : (
            c.unread(title)
          )
        }
      />
      {ps.saved && chosen !== ASKED && <QuietHoursRow saved={ps.saved} save={ps.save} disabled={disabled} />}
    </>
  );
}
