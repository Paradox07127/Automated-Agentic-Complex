import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ComputerUseState } from '../bridge';
import { bridgeFailure } from '../domain/errorText';
import { Banner, Btn } from '../ui';
import { toast } from './toast';

/** `demo=computer-use`: a session acting with two scopes, for screenshots. */
export const COMPUTER_USE_DEMO: ComputerUseState = { granted: ['observation', 'control'], active: true };

/** 操作电脑：角色动手起到这个任务结束、或正在观察时出现在顶栏，可以当场停止；打开「屏幕识读」或「电脑操作」就是同意，不再逐个窗口授权。`demo` replaces the bridge's state. */
export function ComputerUseBanner({ demo }: { demo?: ComputerUseState }) {
  const { t } = useTranslation(['shell', 'common']);
  const [live, setState] = useState<ComputerUseState | null>(null);
  const state = demo ?? live;
  // Not gated on the plug-in switches: a failed read of them must not hide a session that is acting.
  useEffect(() => {
    const cu = getBridge().computerUse;
    let pushed = false;
    // Subscribed before the snapshot is asked for: the shell does not replay a push made before the page subscribed.
    const off = cu.onState((s) => {
      pushed = true;
      setState(s);
    });
    cu.state()
      .then((s) => !pushed && setState(s))
      // A shell without computer control does not implement the op.
      .catch((e) => bridgeFailure(e).code !== 'not_implemented' && console.error('computer use state read failed', e));
    return () => {
      pushed = true;
      off();
    };
  }, []);
  if (!state?.active) return null;
  const granted = state.granted.map((s) => t(`computerUse.scope.${s}`)).join(t('listSep'));
  const stop = () => void getBridge().computerUse.stop().catch(() => toast(t('computerUse.stopFailed'), { severity: 'danger' }));
  return (
    <Banner
      severity="warning"
      title={t('computerUse.title')}
      desc={granted && t('computerUse.granted', { scopes: granted })}
      actions={
        <Btn variant="secondary" onClick={stop}>
          {t('common:actions.stop')}
        </Btn>
      }
    />
  );
}
