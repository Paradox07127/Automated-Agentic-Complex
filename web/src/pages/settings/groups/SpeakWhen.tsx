import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { GameSeg } from '../../../ui/game';
import { optionsOf } from '../native';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import type { ProactiveState } from './SpeakCompanion';

const ASKED = 'asked';

/** The 主动交互频率 level agentd runs without proactive speech (interactions.py). */
const SILENT_LEVEL = 'quiet';

/**
 * One question over 主动发言, 主动提示 and 主动交互频率: 仅响应对话 writes the first two off; each level keeps them on and writes the level.
 * Staying silent altogether is 角色语音输出 off plus 仅响应对话. `children` are the rows under a level, rendered while one is chosen.
 */
export function SpeakWhenRow({ ps, disabled, children }: { ps: ProactiveState; disabled: boolean; children?: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { model, hl, agentdOff, goRow, native } = useSettings();
  const c = useControls();
  const title = labelOf('speakWhen');
  const nameOf = (id: string) => (id === 'speakUp' ? t('speakWhen.speakUp') : labelOf(id));
  const levels = optionsOf(native?.rows.proactive).filter((o) => o.value !== SILENT_LEVEL);
  const level = String(model.value('proactive') ?? '');
  const silent = level === SILENT_LEVEL;
  const raw = model.value('speakUp') === true;
  // Until agentd's companion mode is read there is no choice to show: the row reads「未读到」.
  const read = ps.on !== null;
  // A level reads only while 主动发言 and agentd's companion mode are both on; a level that keeps her silent never reads as a level.
  const chosen = ps.on === true && raw && !silent ? level : ASKED;
  // Once agentd has answered (or cannot), a link to 免打扰时段 while it is not shown lands on this row.
  const childrenGone = read ? chosen === ASKED : ps.failed || agentdOff;
  useEffect(() => {
    if (hl === 'quiet_hours' && childrenGone) goRow('speakWhen');
  }, [hl, childrenGone, goRow]);

  // One pick at a time: the next reads what the last one saved.
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const pick = async (value: string) => {
    // A pick the two stores disagree on is written again.
    if ((value === chosen && raw === (value !== ASKED) && ps.on === (value !== ASKED)) || busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      const on = value !== ASKED;
      const changes: Record<string, boolean | string> = raw === on ? {} : { speakUp: on };
      if (on && level !== value) changes.proactive = value;
      const ids = Object.keys(changes);
      const names = ids.map(nameOf).join(t('shared.listSep'));
      // The model's own toast names a failed config.json write; nothing already written is undone.
      const nativeOk = ids.length === 0 || (await model.save(changes, names));
      if (ps.on !== on) {
        try {
          await ps.saveCompanion(on);
        } catch (e) {
          const message = on ? t('speakWhen.companionOnFailed', { error: failure(e).text }) : t('speakWhen.companionOffFailed', { error: failure(e).text });
          model.notify({ message: nativeOk ? message : t('speakWhen.withSaveFailed', { names, message }), severity: 'danger', persistent: true });
        }
      }
    } finally {
      busy.current = false;
      setSaving(false);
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
              disabled={disabled || saving}
              onChange={(v) => void pick(v)}
            />
          ) : (
            c.unread(title)
          )
        }
      />
      {chosen !== ASKED && children}
    </>
  );
}
