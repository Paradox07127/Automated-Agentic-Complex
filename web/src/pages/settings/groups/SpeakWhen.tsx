import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { GameSeg } from '../../../ui/game';
import { optionsOf } from '../native';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { QuietHoursRow, useProactiveSettings } from './SpeakCompanion';

const ASKED = 'asked';

/** The 主动交互频率 level agentd runs without proactive speech (interactions.py). */
const SILENT_LEVEL = 'quiet';

/** One question over 主动发言, 主动提示 and 主动交互频率: 仅响应对话 writes the first two off, a level keeps them on. */
export function ProactiveRows() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, hl, agentdOff, goRow, native } = useSettings();
  const disabled = ro || agentdOff;
  const ps = useProactiveSettings();
  const companion = ps.saved?.companion_mode;
  const c = useControls();
  const title = labelOf('speakWhen');
  const nameOf = (id: string) => (id === 'speakUp' ? t('speakWhen.speakUp') : labelOf(id));
  const levels = optionsOf(native?.rows.proactive).filter((o) => o.value !== SILENT_LEVEL);
  const level = String(model.value('proactive') ?? '');
  const raw = model.value('speakUp') === true;
  // Until agentd's companion mode is read there is no choice to show: the row reads「未读到」.
  const read = companion !== undefined;
  // A level reads only while 主动发言 and agentd's companion mode are both on; a level that keeps her silent never reads as a level.
  const chosen = companion && raw && level !== SILENT_LEVEL ? level : ASKED;
  // Once agentd has answered (or cannot), a link to 免打扰时段 while it is not shown lands on this row.
  const childrenGone = read ? chosen === ASKED : ps.failed || agentdOff;
  useEffect(() => {
    if (hl === 'quiet_hours' && childrenGone) goRow('speakWhen');
  }, [hl, childrenGone, goRow]);

  // One pick at a time. The control stays on meanwhile: turning it off would drop the keyboard's focus.
  const saving = useRef(false);
  const pick = async (value: string) => {
    // A pick the two stores disagree on is written again.
    const on = value !== ASKED;
    if (saving.current || (value === chosen && raw === on && companion === on)) return;
    saving.current = true;
    try {
      const changes: Record<string, boolean | string> = raw === on ? {} : { speakUp: on };
      if (on && level !== value) changes.proactive = value;
      const ids = Object.keys(changes);
      const names = ids.map(nameOf).join(t('shared.listSep'));
      // The model's own toast names a failed config.json write; nothing already written is undone.
      const nativeOk = ids.length === 0 || (await model.save(changes, names));
      if (companion !== on) {
        try {
          await ps.save({ companion_mode: on });
        } catch (e) {
          const message = on ? t('speakWhen.companionOnFailed', { error: failure(e).text }) : t('speakWhen.companionOffFailed', { error: failure(e).text });
          model.notify({ message: nativeOk ? message : t('speakWhen.withSaveFailed', { names, message }), severity: 'danger', persistent: true });
        }
      }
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
              options={[{ value: ASKED, label: t('speakWhen.asked') }, ...levels]}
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
