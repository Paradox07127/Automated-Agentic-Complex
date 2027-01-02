import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { shellPlatform } from '../../../bridge/platformText';
import { MOTION_WEIGHTS, offerOf } from '../../../../../protocol/ui-bridge/components.mts';
import { Confirm } from '../../../shell/feedback';
import { Btn, RadioDot, RadioDotGroup } from '../../../ui';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { sizeText } from '../../../domain/components';
import { ComponentLine, SERVICE_NOTES, type ComponentRow, type Components } from './Components';
import styles from './MotionModel.module.css';

const MODELS = ['ardy', 'hymotion-lite', 'hymotion'] as const;
type MotionModel = (typeof MODELS)[number];

/** Seconds for a motion of 4 seconds, its words read too, and the most memory the service held, GB; measured on MEASURED_ON. */
const COST = {
  mac: { ardy: [0.2, 2.3], 'hymotion-lite': [1.6, 6.3], hymotion: [2.3, 7.2] },
  windows: { ardy: [0.2, 1.7], 'hymotion-lite': [1.0, 5.4], hymotion: [1.4, 6.7] },
} as const satisfies Record<string, Record<MotionModel, readonly [number, number]>>;
const MEASURED_ON = { mac: 'Apple M5 Max', windows: 'RTX 5090' } as const;

/** The numbers set for one model mean something else to another: a change of model leaves them to it. */
export const useUntuned = () => {
  const { model } = useSettings();
  return Object.fromEntries(['motionSteps', 'motionTextWeight', 'motionPathWeight'].filter((id) => typeof model.value(id) === 'number').map((id) => [id, '']));
};

const useModel = (): MotionModel => {
  const { model } = useSettings();
  return MODELS.find((m) => m === model.value('motionModel')) ?? 'ardy';
};

/** 动作模型 with 更换 once service.motion is installed, and a row for each other model that is or was to be installed. */
export function MotionModelRows({ c, base, onPick }: { c: Components; base: ComponentRow | null; onPick: () => void }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro } = useSettings();
  const used = useModel(), untuned = useUntuned();
  const installed = (id: string) => c.body?.store.installed.some((i) => i.id === id) === true;
  const baseInstalled = base !== null && c.body?.store.installed.some((i) => i.id === base.id && i.broken === null) === true && !base.unfit;
  const weights = Object.entries(MOTION_WEIGHTS).flatMap(([name, id]) => {
    const row = c.rows.find((r) => r.id === id);
    return row && (row.job || row.note || installed(id) || row.actions.includes('update') || row.actions.includes('remove')) ? [[name, row] as const] : [];
  });
  return (
    <>
      {baseInstalled && (
        <SetRow
          id="motionModel"
          title={labelOf('motionModel')}
          control={
            <span className={styles.used}>
              <span>{t(`motionModel.name.${used}`)}</span>
              <Btn size="sm" variant="ghost" label={t('motionModel.change')} disabled={ro || c.busy !== null} disabledReason={t('shared.cantOperate')} onClick={onPick}>
                {t('motionModel.changeShort')}
              </Btn>
            </span>
          }
        />
      )}
      {weights.map(([name, row]) => (
        <ComponentLine key={row.id} c={c} row={row} onInstall={onPick} onRemove={async () => name === used && model.set('motionModel', 'ardy', untuned)} />
      ))}
    </>
  );
}

/** Which motion model to use, with what each costs; one that is not there yet is downloaded and used once it is. */
export function MotionModelDialog({ c, base, onClose }: { c: Components; base: ComponentRow; onClose: () => void }) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const used = useModel(), untuned = useUntuned();
  const [picked, setPicked] = useState<MotionModel>(used);
  const platform = shellPlatform();
  const has = (id: string) => c.body?.store.installed.some((i) => i.id === id && i.broken === null) === true;
  /** The downloads `m` still needs, null when one of them is not offered. */
  const downloads = (m: MotionModel) => {
    const ids = [base.id, ...(m === 'ardy' ? [] : [MOTION_WEIGHTS[m]])].filter((id) => !has(id));
    const offers = ids.map((id) => offerOf(c.body, id));
    return offers.every((o) => o !== null) ? offers : null;
  };
  const sum = (m: MotionModel, key: 'bytes' | 'installed_bytes') => (downloads(m) ?? []).reduce((all, o) => all + o[key], 0);
  const first = !has(base.id), bytes = sum(picked, 'bytes');
  const what = t('components.action.install', { title: base.title });
  const confirm = () => {
    onClose();
    const needed = downloads(picked)!.map((o) => o.id);
    void c.act(first ? what : t('motionModel.change'), async () => {
      for (const id of needed) await getBridge().components.install(id, id === base.id || picked === 'ardy' ? {} : { ...untuned, motionModel: picked });
      if (picked !== used && (picked === 'ardy' || !needed.includes(MOTION_WEIGHTS[picked]))) await model.set('motionModel', picked, untuned);
    });
  };
  const list = [
    ...(bytes > 0 ? [t('components.mocap.size', { download: sizeText(bytes), disk: sizeText(sum(picked, 'installed_bytes')) })] : []),
    ...(first ? SERVICE_NOTES.motion.filter((note) => picked === 'ardy' || (note !== 'motion.source' && note !== 'motion.licence')).map((note) => t(`components.${note}`)) : []),
    ...(picked === 'ardy' ? [] : [t('motionModel.noRoute'), t('motionModel.source'), t('motionModel.licence')]),
    t('motionModel.measured', { machine: MEASURED_ON[platform] }),
  ];
  return (
    <Confirm
      title={first ? t('components.mocap.title', { what }) : t('motionModel.change')}
      confirmLabel={bytes > 0 ? t('components.motion.go') : t('motionModel.use')}
      off={picked === used && !first && bytes === 0 ? t('motionModel.inUse') : null}
      onCancel={onClose}
      onConfirm={confirm}
    >
      <RadioDotGroup label={labelOf('motionModel')} className={styles.models}>
        <span className={styles.head} aria-hidden>
          <span>{t('motionModel.time')}</span>
          <span>{t(platform === 'windows' ? 'motionModel.gpuMemory' : 'motionModel.memory')}</span>
          <span>{t('motionModel.download')}</span>
        </span>
        {MODELS.map((m) => {
          const [seconds, gb] = COST[platform][m], name = t(`motionModel.name.${m}`), there = downloads(m);
          const cells = [t('motionModel.seconds', { n: seconds }), `${gb} GB`, there === null ? t('motionModel.unavailable') : there.length === 0 ? t('services.installed') : sizeText(sum(m, 'bytes'))];
          return (
            <span key={m} className={styles.model} data-picked={m === picked || undefined} data-off={there === null || undefined} onClick={() => there !== null && setPicked(m)}>
              <RadioDot checked={m === picked} label={[name, ...cells].join(' ')} disabled={there === null} tabStop={m === picked} onSelect={() => setPicked(m)} />
              <span className={styles.name}>{name}</span>
              {cells.map((cell, at) => <span key={at} className={styles.cell}>{cell}</span>)}
            </span>
          );
        })}
      </RadioDotGroup>
      <ul>
        {list.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </Confirm>
  );
}
