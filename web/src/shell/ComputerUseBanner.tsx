import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ComputerUseState } from '../bridge';
import { Banner, Btn } from '../ui';
import { usePlugins } from './plugins';
import { toast } from './toast';

/** `demo=computer-use`: a session acting with two scopes, for screenshots. */
export const COMPUTER_USE_DEMO: ComputerUseState = { granted: ['observation', 'control'], active: true };

/** 操作电脑：只在角色观察或操作时出现在顶栏，可以当场停止；打开「屏幕识读」或「电脑操作」就是同意，不再逐个窗口授权。`demo` replaces the bridge's state. */
export function ComputerUseBanner({ demo }: { demo?: ComputerUseState }) {
  const { t } = useTranslation(['shell', 'common']);
  const plugins = usePlugins();
  const on = plugins.screen_reading || plugins.computer_use;
  const [live, setState] = useState<ComputerUseState | null>(null);
  const state = demo ?? (on ? live : null);
  useEffect(() => {
    if (!on) return;
    const cu = getBridge().computerUse;
    let pushed = false;
    cu.state()
      .then((s) => !pushed && setState(s))
      .catch((e) => console.error('computer use state read failed', e));
    const off = cu.onState((s) => {
      pushed = true;
      setState(s);
    });
    return () => {
      pushed = true;
      off();
    };
  }, [on]);
  if (!state?.active) return null;
  const granted = state.granted.map((s) => t(`computerUse.scope.${s}`)).join(t('listSep'));
  const stop = () => void getBridge().computerUse.stop().catch(() => toast(t('computerUse.stopFailed'), { severity: 'danger' }));
  return (
    <Banner
      severity="warning"
      title={t('computerUse.title')}
      {...(granted ? { desc: t('computerUse.granted', { scopes: granted }) } : {})}
      actions={
        <Btn variant="secondary" onClick={stop}>
          {t('common:actions.stop')}
        </Btn>
      }
    />
  );
}
