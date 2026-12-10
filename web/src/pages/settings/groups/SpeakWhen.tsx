import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { GameSeg } from '../../../ui/game';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import type { ProactiveState } from './SpeakCompanion';

type When = 'asked' | 'active';

/** What each choice writes: config.json `speakUp` and agentd's companion_mode. Staying silent altogether is 出声 off plus 只在我问时. */
const SPEAK_WHEN: Array<{ value: When; speakUp: boolean; companion: boolean }> = [
  { value: 'asked', speakUp: false, companion: false },
  { value: 'active', speakUp: true, companion: true },
];

/** The 主动程度 level agentd runs without proactive speech (interactions.py). */
export const SILENT_LEVEL = 'quiet';

/**
 * One question over 主动发言, 主动提示 and a 主动程度 that keeps speech on.
 * `children` are the rows under 主动, rendered while it is chosen; `asked` stands in for them under 只在我问时.
 */
export function SpeakWhenRow({ ps, disabled, children, asked }: { ps: ProactiveState; disabled: boolean; children?: ReactNode; asked?: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { model, hl, agentdOff, goRow } = useSettings();
  const title = labelOf('speakWhen');
  const nameOf = (id: string) => (id === 'speakUp' ? t('speakWhen.speakUp') : labelOf('proactive'));
  const silent = model.value('proactive') === SILENT_LEVEL;
  const raw = model.value('speakUp') === true;
  const cur = { speakUp: raw && !silent, companion: ps.on };
  // A mix that is neither choice shows the one agentd's companion mode matches; a level that keeps her silent never reads as 主动.
  const chosen = SPEAK_WHEN.find((w) => w.speakUp === cur.speakUp && w.companion === cur.companion) ?? SPEAK_WHEN.find((w) => w.companion === (cur.companion === true && !silent));
  // Once agentd has answered (or cannot), a link to 免打扰时段 while it is not shown lands on this row.
  const childrenGone = chosen?.value !== 'active' && (ps.on !== null || agentdOff);
  useEffect(() => {
    if (hl === 'quiet_hours' && childrenGone) goRow('speakWhen');
  }, [hl, childrenGone, goRow]);

  const pick = async (value: string) => {
    const w = SPEAK_WHEN.find((x) => x.value === value);
    if (!w) return;
    const changes: Record<string, boolean | string> = raw === w.speakUp ? {} : { speakUp: w.speakUp };
    if (w.speakUp && silent) changes.proactive = 'balanced';
    const ids = Object.keys(changes);
    const names = ids.map(nameOf).join(t('shared.listSep'));
    // The model's own toast names a failed config.json write; nothing already written is undone.
    const nativeOk = ids.length === 0 || (await model.save(changes, names));
    if (cur.companion !== w.companion) {
      try {
        await ps.saveCompanion(w.companion);
      } catch (e) {
        const message = w.companion ? t('speakWhen.companionOnFailed', { error: failure(e).text }) : t('speakWhen.companionOffFailed', { error: failure(e).text });
        model.notify({ message: nativeOk ? message : t('speakWhen.withSaveFailed', { names, message }), severity: 'danger', persistent: true });
      }
    }
  };

  return (
    <>
      <SetRow
        id="speakWhen"
        title={title}
        desc={chosen?.value === 'active' ? t('speakWhen.descActive') : t('speakWhen.descAsked')}
        info={t('speakWhen.info', { mute: labelOf('mute') })}
        disabled={disabled}
        disabledReason={t('speakWhen.readOnly')}
        control={<GameSeg variant="setting" label={title} value={chosen?.value ?? ''} options={SPEAK_WHEN.map((w) => ({ value: w.value, label: t(`speakWhen.${w.value}`) }))} disabled={disabled} onChange={(v) => void pick(v)} />}
      />
      {chosen?.value === 'active' ? children : asked}
    </>
  );
}
