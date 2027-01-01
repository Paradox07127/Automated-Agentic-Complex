import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DANCE_LOOK, type DanceLook } from '../../../../protocol/ui-bridge/dances.mts';
import { getBridge, type SettingValue } from '../../bridge';
import { toast } from '../../shell/toast';
import { Btn, SRow, SRowCompactScope, Switch } from '../../ui';
import { isChanged, SettingRows } from '../settings/SettingRows';
import { settleNow } from '../settings/SettleSlider';
import type { SettingsModel } from '../settings/model';
import type { Native } from '../settings/native';
import styles from './Panel.module.css';

interface LookPanelProps {
  native: Native;
  model: SettingsModel;
  /** The dance it is of; null without one. */
  title: string | null;
  /** The dance's own look; null while it has the user's picture settings. */
  own: DanceLook | null;
  /** Resolves whether it was saved. */
  onOwn: (look: DanceLook | null) => Promise<boolean>;
  /** She shows a model drawn with the app's own shaders. */
  plain: boolean;
}

const NONE: ReadonlySet<string> = new Set();
const empty = (o: object) => Object.keys(o).length === 0;
/** What the panel whose values the stage shows tries: one that closes takes back its own only. */
let trying: object | null = null;

/** The picture beside the stage: the user's picture settings, or the look this dance has of its own. */
export function LookPanel({ native, model, title, own, onOwn, plain }: LookPanelProps) {
  const { t } = useTranslation(['mmd', 'common', 'character', 'settings']);
  // What the stage shows ahead of the save, at most once a frame.
  const tried = useRef<DanceLook>({});
  const frame = useRef(0);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const show = () => void getBridge().avatar.preview.look(empty(tried.current) ? null : tried.current).catch((e: unknown) => console.error('preview look failed', e));
  const onDrag = (values: Record<string, SettingValue>) => {
    trying = tried;
    // Nothing is saved after a drag back to the saved value.
    tried.current = Object.fromEntries(Object.entries({ ...tried.current, ...values }).filter(([id, v]) => v !== n.saved[id]));
    frame.current ||= requestAnimationFrame(() => {
      frame.current = 0;
      show();
    });
  };
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    if (empty(tried.current)) return;
    tried.current = {};
    // The sliders save what they still hold as they go.
    void Promise.resolve().then(() => saves.current).finally(() => {
      if (trying === tried) void getBridge().avatar.preview.look(null).catch(() => {});
    });
  }, []);
  // The look as last sent: the state has it only once it is saved.
  const sending = useRef(0);
  const kept = useRef(own);
  if (sending.current === 0) kept.current = own;
  const keep = (look: DanceLook | null) => {
    const was = kept.current;
    kept.current = look;
    sending.current += 1;
    return onOwn(look).then((ok) => {
      sending.current -= 1;
      if (!ok && kept.current === look) kept.current = was;
      return ok;
    });
  };
  const save = async (values: Record<string, SettingValue>, label: string): Promise<boolean> => {
    const saving = kept.current ? keep({ ...kept.current, ...values }) : model.save(values, label);
    saves.current = saving;
    const ok = await saving;
    const left = Object.entries(tried.current).filter(([id, v]) => values[id] !== v);
    if (left.length < Object.keys(tried.current).length) {
      tried.current = Object.fromEntries(left);
      show();
    }
    return ok;
  };

  const n: Native = own ? { ...native, saved: { ...native.saved, ...own } } : native;
  const rows = DANCE_LOOK.filter((id) => n.rows[id] != null), changed = rows.filter((id) => isChanged(n, id));
  const [anew, setAnew] = useState(0);
  /** What the sliders still held is sent, and the values with it. The rows start anew: none goes on showing a value of before the change that follows. */
  const settledNow = () => {
    settleNow();
    setAnew((k) => k + 1);
    return { ...native.saved, ...kept.current, ...tried.current };
  };
  const reset = async () => {
    const saved = settledNow(), ids = rows.filter((id) => isChanged({ ...n, saved }, id));
    const defaults = Object.fromEntries(ids.map((id) => [id, native.rows[id]!.default])), was = Object.fromEntries(ids.map((id) => [id, saved[id]!]));
    const mine = kept.current !== null;
    const put = (values: DanceLook, what: string) => (mine ? keep({ ...kept.current, ...values }) : model.save(values, what));
    if (!(await put(defaults, t('settings:model.defaults')))) return;
    toast(t('look.reset'), { action: { label: t('common:actions.undo'), onClick: () => void put(was, t('panel.look')) } });
  };
  const only = (on: boolean) => {
    const saved = settledNow(), was = kept.current;
    void keep(on ? Object.fromEntries(rows.map((id) => [id, saved[id]!])) : null).then((ok) => {
      const undo = () => {
        settledNow();
        void keep(was);
      };
      if (ok && !on) toast(t('look.shared', { title: title! }), { action: { label: t('common:actions.undo'), onClick: undo } });
    });
  };
  return (
    <SRowCompactScope desc="under">
      <div className={styles.panel} data-look={own ? 'own' : 'all'}>
        <SRow
          id="dance-look-own"
          title={t('look.only')}
          desc={own ? t('look.onlyOn', { title: title! }) : t('look.onlyOff')}
          control={<Switch label={t('look.only')} checked={own !== null} disabled={title === null} onChange={only} />}
        />
        <SettingRows
          key={anew}
          n={n}
          only={rows}
          set={(id, v) => save({ [id]: v }, n.rows[id]!.label)}
          setMany={(_id, values, label) => save(values, label)}
          pending={NONE}
          plain={plain}
          onDrag={onDrag}
        />
        <div className={styles.foot}>
          <Btn size="sm" disabled={changed.length === 0} disabledReason={t('character:voice.allDefault')} onClick={() => void reset()}>
            {t('common:actions.resetToDefault')}
          </Btn>
        </div>
      </div>
    </SRowCompactScope>
  );
}
