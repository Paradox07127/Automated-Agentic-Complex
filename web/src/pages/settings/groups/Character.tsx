import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SettingValue } from '../../../bridge';
import { useHotkeyLabels } from '../../../shell/hotkeys';
import { useRoster } from '../../../data/roster';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { bridgeFailure, shellReason } from '../../../domain/errorText';
import { currentOf, drawnPlain, RUNTIME_DOWN, useHostCharacter, useOffDesktop } from '../../../features/character/useHostCharacter';
import i18next from '../../../i18n';
import { toast } from '../../../shell/toast';
import { Skel, SRow } from '../../../ui';
import { PowerState } from '../../../ui/game';
import { showHer } from '../../character/operatorScene';
import { QUALITY_ROWS } from '../../../../../protocol/settings/quality.mts';
import { type CharTab, SHOWN_WHEN } from '../sections';
import { isChanged, SettingRows, tabRows } from '../SettingRows';
import { useLook } from '../../../features/character/useLook';
import { useSettings } from '../ctx';
import { SettleSlider } from '../SettleSlider';
import styles from './Character.module.css';

/** 角色大小: sent once the slider rests; only the newest request rolls back. Held while she is not running: the size goes to the renderer only. */
function SizeRow({ offline, why }: { offline: boolean; why: string }) {
  const { t } = useTranslation('settingsGroups');
  const look = useLook();
  const keys = useHotkeyLabels();
  const asked = useRef(0);
  const setSize = (v: number) => {
    const was = look.scale;
    const k = ++asked.current;
    look.setScale(v);
    return getBridge()
      .avatar.setScale(v / 100)
      .then(
        () => true,
        (e: unknown) => {
          if (k === asked.current) look.setScale(was);
          toast(bridgeFailure(e).code === 'not_implemented' ? t('character.scaleUnsupported') : t('character.scaleNoReply'), { severity: 'danger' });
          return false;
        },
      );
  };
  return (
    <SRow
      id="look-scale"
      title={t('character.size')}
      desc={i18next.t('settings:rowDesc.lookScale', { key: keys.hk_figure ?? '' })}
      control={<SettleSlider label={t('character.size')} min={50} max={200} step={5} value={look.scale} defaultValue={100} unit="%" disabled={offline} disabledReason={why} onSettle={setSize} />}
    />
  );
}

/** No figure of hers on a screen: the slider is held on 0. */
const NO_LINE = { at: 0, min: -1, max: 1 };

/** 地面高度: her standing line, sent once the slider rests. Its ends come from the screen she is on. */
function GroundRow({ why }: { why: string }) {
  const { t } = useTranslation('settingsGroups');
  const line = useRuntimeSnapshot()?.avatar.ground;
  const title = t('character.ground');
  const { at, min, max } = line ?? NO_LINE;
  const setGround = (v: number) =>
    getBridge().avatar.setGround(v).then(
      () => true,
      (e: unknown) => {
        toast(i18next.t('character:scene.failed', { what: title, reason: shellReason(e) }), { severity: 'danger' });
        return false;
      },
    );
  return (
    <SRow
      id="look-ground"
      title={title}
      desc={i18next.t('settings:rowDesc.lookGround')}
      control={<SettleSlider label={title} min={min} max={max} step={1} value={at} defaultValue={0} unit="px" disabled={!line} disabledReason={why} onSettle={setGround} />}
    />
  );
}

/** One group's rows; each saves at once and the desktop character takes it live. */
export function CharGroup({ tab }: { tab: CharTab }) {
  const { t } = useTranslation(['settingsGroups', 'common', 'settings', 'character']);
  const { native: n, nativeErr, setPageReset, model } = useSettings();
  const host = useHostCharacter();
  const roster = useRoster().data;
  const plain = drawnPlain(currentOf(roster, host.current), useRuntimeSnapshot()?.avatar.appearance ?? null);
  const offline = host.avatar != null && RUNTIME_DOWN.has(host.avatar.state);
  const away = useOffDesktop();
  const undrawn = away === 'none' ? t('character:page.empty') : away === 'noModel' ? t('character:name.noModel') : null;
  const why = undrawn ?? (offline && !away ? t('character.restartFirst', { name: t('character.restartProcess') }) : t('character.notOut'));

  // While these rows are open she walks clear of the main window, so a change shows on her.
  useEffect(() => {
    getBridge().avatar.keepClearOfMain(true).catch((e) => console.error('keepClearOfMain(true) failed', e));
    return () => void getBridge().avatar.keepClearOfMain(false).catch((e) => console.error('keepClearOfMain(false) failed', e));
  }, []);

  const reset = useRef(() => {});
  const rows = n ? tabRows(n, tab) : [];
  const changed = n ? rows.filter((id) => isChanged(n, id)) : [];
  const changedN = changed.length;
  useEffect(() => {
    if (!setPageReset) return;
    setPageReset({ n: changedN, run: () => reset.current() });
    return () => setPageReset(null);
  }, [setPageReset, changedN]);

  if (!n) return <Skel rows={8} still={nativeErr} />;
  if (rows.length === 0) return <div className={styles.none}>{t('character.none')}</div>;

  const restart = () =>
    void getBridge()
      .supervisor.restart('avatar')
      .then(
        () => toast(t('character.restarting')),
        () => toast(t('character.restartFailed'), { severity: 'danger' }),
      );
  const setMany = async (row: string, changes: Record<string, SettingValue>, label: string) => {
    const saved = await model.save(changes, label);
    if (saved) model.flash(row);
    return saved;
  };
  reset.current = () =>
    model.ask({
      title: t('settings:applyBar.resetTitle'),
      note: t('settings:applyBar.resetCount', { count: changed.length }),
      list: changed.map((id) => n.rows[id]?.label ?? id),
      confirmLabel: t('common:actions.resetToDefault'),
      onConfirm: async () => void (await model.resetTo(Object.fromEntries(changed.map((id) => [id, n.rows[id]!.default])))),
    });

  const toGame = async (ids: string[]) => {
    // A row of the quality tiers takes the tier with it.
    const tier = ids.some((id) => id in QUALITY_ROWS) ? ['rnd.quality'] : [];
    const was = Object.fromEntries([...ids, ...tier].map((id) => [id, n.saved[id]!]));
    const res = await model.resetTo(Object.fromEntries(ids.map((id) => [id, n.rows[id]!.default])));
    if (!res.saved || res.notApplied) return;
    toast(t('character.toGame'), { action: { label: t('common:actions.undo'), onClick: () => void model.save(was, i18next.t('character:sections.render.effects')) } });
  };
  const pending = new Set(Object.keys(model.reloading));
  return (
    <>
      {offline && (
        <PowerState
          state="unlinked"
          mode="block"
          title={t('character.desktopOperator')}
          reason={undrawn ?? t(away ? 'character:name.hidden' : 'character.offline')}
          action={undrawn ? undefined : away ? { label: t('character:name.show'), onClick: () => showHer(toast) } : { label: t('character.restartProcess'), onClick: restart }}
        >
          {null}
        </PowerState>
      )}
      <SettingRows
        lead={
          tab === 'render' ? (
            <>
              <SizeRow offline={offline} why={why} />
              {SHOWN_WHEN['look-ground']!(n.saved) && <GroundRow why={why} />}
            </>
          ) : undefined
        }
        n={n}
        tab={tab}
        set={model.set}
        setMany={setMany}
        pending={pending}
        plain={plain}
        toGame={(ids) => void toGame(ids)}
      />
    </>
  );
}
