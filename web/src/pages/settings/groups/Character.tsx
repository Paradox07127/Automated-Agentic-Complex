import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SettingValue } from '../../../bridge';
import { bridgeFailure, settingsReadFail } from '../../../domain/errorText';
import { RUNTIME_DOWN, useHostCharacter } from '../../../features/character/useHostCharacter';
import i18next from '../../../i18n';
import { toast } from '../../../shell/toast';
import { ErrBar, Skel, SRow } from '../../../ui';
import { PowerState } from '../../../ui/game';
import type { CharTab } from '../sections';
import { isChanged, SettingRows, tabRows } from '../SettingRows';
import { useNative } from '../../../data/settings';
import { useLook } from '../../../features/character/useLook';
import { useSettings } from '../ctx';
import { rowOf } from '../registry';
import { SettleSlider } from '../SettleSlider';
import styles from './Character.module.css';
import { RenderLoad } from './RenderLoad';

/** 角色大小: sent once the slider rests; only the newest request rolls back. Held while she is not running: the size goes to the renderer only. */
function SizeRow({ offline }: { offline: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const look = useLook();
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
      desc={i18next.t('settings:rowDesc.lookScale')}
      data-size-row=""
      control={<SettleSlider label={t('character.size')} min={50} max={200} step={5} value={look.scale} defaultValue={100} unit="%" disabled={offline} onSettle={setSize} />}
    />
  );
}

export function BehaviorGroup() {
  return <CharGroup tab="behavior" />;
}

export function RenderGroup() {
  return <CharGroup tab="render" />;
}

/** One group's rows; each saves at once and the desktop character takes it live. */
export function CharGroup({ tab }: { tab: CharTab }) {
  const { t } = useTranslation(['settingsGroups', 'common', 'settings']);
  const q = useNative();
  const { item, setPageReset, model } = useSettings();
  const avatar = getBridge().capabilities.avatar;
  const host = useHostCharacter(avatar);
  const offline = host.avatar != null && RUNTIME_DOWN.has(host.avatar.state);
  const n = q.data;

  const loaded = n != null;
  useEffect(() => {
    if (loaded && item) document.getElementById(`set-${rowOf(item)}`)?.scrollIntoView?.({ block: 'center' });
  }, [loaded, item]);

  // While these rows are open she walks clear of the main window, so a change shows on her.
  useEffect(() => {
    if (!avatar) return;
    getBridge().avatar.keepClearOfMain(true).catch((e) => console.error('keepClearOfMain(true) failed', e));
    return () => void getBridge().avatar.keepClearOfMain(false).catch((e) => console.error('keepClearOfMain(false) failed', e));
  }, [avatar]);

  const reset = useRef(() => {});
  const changed = n ? tabRows(n, tab).filter((id) => isChanged(n, id)) : [];
  const changedN = changed.length;
  useEffect(() => {
    if (!setPageReset) return;
    setPageReset({ n: changedN, run: () => reset.current() });
    return () => setPageReset(null);
  }, [setPageReset, changedN]);

  if (q.isError) return <ErrBar message={t('character.readFailed', { error: settingsReadFail(q.error) })} onRetry={() => void q.refetch()} />;
  if (!n) return <Skel rows={8} />;
  if (tabRows(n, tab).length === 0) return <div className={styles.none}>{t('character.none')}</div>;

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

  const pending = new Set(Object.keys(model.reloading));
  return (
    <>
      {offline && (
        <PowerState state="unlinked" mode="block" title={t('character.desktopOperator')} reason={t('character.offline')} action={{ label: t('character.restartProcess'), onClick: restart }}>
          {null}
        </PowerState>
      )}
      <SettingRows
        lead={tab === 'render' && avatar ? <SizeRow offline={offline} /> : undefined}
        load={tab === 'render' && avatar ? <RenderLoad cap={Number(n.saved['rnd.fps'])} reloading={pending.size > 0} /> : undefined}
        n={n}
        tab={tab}
        set={model.set}
        setMany={setMany}
        pending={pending}
        offline={offline}
        toast={toast}
      />
    </>
  );
}
