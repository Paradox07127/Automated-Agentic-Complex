import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CharacterBindingResponse } from '../../bridge/agentd-routes.generated';
import { useSavedSettings } from '../../data/settings';
import { navigate } from '../../shell/nav';
import { Btn, Fold, IconBtn, SecHead, Select, SRow } from '../../ui';
import { SettleSlider } from '../settings/SettleSlider';
import rowStyles from '../../ui/PaneRow.module.css';
import styles from './Temper.module.css';

/** What the user changed of her temper, item by item. */
export type Temper = NonNullable<CharacterBindingResponse['persona']['overrides']['temper']>;
type Reactions = NonNullable<Temper['reactions']>;
type Likes = NonNullable<Temper['likes']>;
type Emotion = NonNullable<Reactions['pat']>;

const SCALES = ['joy', 'hurt', 'recover', 'outward'] as const;
const REACTIONS = ['praise', 'insult', 'pat', 'pinch', 'failed'] as const satisfies readonly (keyof Reactions)[];
const EMOTIONS = ['happy', 'shy', 'confident', 'calm', 'serious', 'surprised', 'puzzled', 'sulky', 'disdain', 'hurt', 'sad', 'worried', 'afraid', 'angry', 'sleepy'] as const satisfies readonly Emotion[];
const ACTS = ['tea', 'read', 'quiet_sit', 'window_top', 'stretch', 'walk', 'observe', 'guard'] as const satisfies readonly (keyof Likes)[];
/** What a slider reads, in hundredths of what is stored. */
const ENERGY = { min: -30, max: 30 };
const SCALE = { min: 50, max: 150, unit: '%' };
/** agentd's routine takes no more of a like than this (character/routine.py LEAN_LEAST, LEAN_MOST). */
const LIKE = { min: 65, max: 145, unit: '%' };
const read = (v: number) => Number((v * 100).toFixed(4));
/** Hurt from here up with recover from here down leaves her low more often. */
const OFTEN_LOW = { hurt: 1.3, recover: 0.7 };
/** The option for null: the reaction is hers to choose. */
const HERS = 'hers';

/** `own` with `key` at `value`, left out where that is `usual`, her package's. */
function given<T extends object, K extends keyof T>(own: T, key: K, value: T[K], usual: T[K]): T {
  const { [key]: _old, ...rest } = own;
  return (value === usual ? rest : { ...rest, [key]: value }) as T;
}
const empty = (o: object) => Object.keys(o).length === 0;
/** `own` with a part of it replaced, left out once empty. */
function withPart<K extends 'reactions' | 'likes'>(own: Temper, part: K, next: NonNullable<Temper[K]>): Temper {
  const { [part]: _old, ...rest } = own;
  return empty(next) ? rest : { ...rest, [part]: next };
}

interface TemperFoldProps {
  own: Temper;
  /** Her package's, whole. */
  base: Required<Temper>;
  save: (next: (own: Temper) => Temper) => Promise<boolean>;
}

/** 情绪表现 under 性格: how lively she is, how easily she is glad or hurt, how much of it shows, her first face, and what she likes to do. */
export function TemperFold({ own, base, save }: TemperFoldProps) {
  const { t } = useTranslation(['character', 'common', 'game', 'settingsItems']);
  const [open, setOpen] = useState(false);
  // 心情变化 off keeps her at her usual self, which these sliders then do not change.
  const still = useSavedSettings().data?.['beh.moods'] === false;
  const off = t('temper.off', { name: t('settingsItems:items.mood_changes') });
  const cur = { ...base, ...own };

  const row = (id: string, title: string, control: ReactNode, back: (() => unknown) | null, more: { desc?: string | undefined; disabled?: boolean } = {}) => (
    <SRow
      key={id}
      id={`temper_${id}`}
      title={title}
      tone="dark"
      className={`${rowStyles.row} ${styles.row}`}
      data-row={`persona.temper.${id}`}
      data-modified={back != null || undefined}
      {...more}
      disabledReason={more.disabled ? off : undefined}
      control={
        <>
          {control}
          <span className={styles.back}>{back && <IconBtn icon="undo" size="sm" label={t('temper.back', { label: title })} onClick={() => void back()} />}</span>
        </>
      }
    />
  );
  const slider = (label: string, range: typeof ENERGY & { unit?: string }, value: number, usual: number, onSettle: (v: number) => Promise<boolean>, disabled = false) => (
    <SettleSlider label={label} {...range} value={read(value)} defaultValue={read(usual)} disabled={disabled} onSettle={(v) => onSettle(v / 100)} />
  );

  const scale = (key: 'energy' | (typeof SCALES)[number]) => {
    const title = t(`temper.${key}`);
    const set = (v: number) => save((was) => given(was, key, v, base[key]));
    const bar = slider(title, key === 'energy' ? ENERGY : SCALE, cur[key], base[key], set, still);
    return row(
      key,
      title,
      key === 'energy' ? (
        <span className={styles.ends}>
          {bar}
          <small aria-hidden="true">
            <span>{t('temper.slow')}</span>
            <span>{t('temper.lively')}</span>
          </small>
        </span>
      ) : bar,
      own[key] === undefined ? null : () => set(base[key]),
      { disabled: still, desc: !still && key === 'hurt' && cur.hurt >= OFTEN_LOW.hurt && cur.recover <= OFTEN_LOW.recover ? t('temper.oftenLow') : undefined },
    );
  };
  const reaction = (key: (typeof REACTIONS)[number]) => {
    const title = t(`temper.reaction.${key}`);
    const usual = base.reactions[key] ?? null;
    const mine = own.reactions?.[key];
    const set = (v: Emotion | null) => save((was) => withPart(was, 'reactions', given(was.reactions ?? {}, key, v, usual)));
    return row(
      key,
      title,
      <Select
        label={title}
        width={180}
        value={(mine === undefined ? usual : mine) ?? HERS}
        options={[{ value: HERS, label: t('temper.hers') }, ...EMOTIONS.map((e) => ({ value: e, label: t(`breeze.emotion.${e}`) }))]}
        onChange={(v) => void set(v === HERS ? null : (v as Emotion))}
      />,
      mine === undefined ? null : () => set(usual),
    );
  };
  const like = (key: (typeof ACTS)[number]) => {
    const title = t(`temper.like.${key}`);
    const usual = base.likes[key] ?? 1;
    const mine = own.likes?.[key];
    const set = (v: number) => save((was) => withPart(was, 'likes', given(was.likes ?? {}, key, v, usual)));
    return row(key, title, slider(title, LIKE, mine ?? usual, usual, set), mine === undefined ? null : () => set(usual));
  };

  return (
    <Fold
      label={t('temper.title')}
      open={open}
      onToggle={setOpen}
      summary={empty(own) ? undefined : t('game:changed')}
      right={
        open ? (
          <Btn size="sm" disabled={empty(own)} disabledReason={t('breeze.allDefault')} onClick={() => void save(() => ({}))}>
            {t('common:actions.resetToDefault')}
          </Btn>
        ) : undefined
      }
    >
      <div className={rowStyles.stack}>
        {still && (
          <SRow
            id="temper_off"
            title={off}
            tone="dark"
            control={
              <Btn size="sm" go onClick={() => navigate({ page: 'settings', group: 'behavior', item: 'beh.moods' })}>
                {t('common:actions.goToSettings')}
              </Btn>
            }
          />
        )}
        {scale('energy')}
        {SCALES.map(scale)}
      </div>
      <SecHead title={t('temper.reactions')} />
      <div className={rowStyles.stack}>{REACTIONS.map(reaction)}</div>
      <Fold label={t('temper.likes')} summary={own.likes && t('game:changed')}>
        <div className={rowStyles.stack}>{ACTS.map(like)}</div>
      </Fold>
    </Fold>
  );
}
