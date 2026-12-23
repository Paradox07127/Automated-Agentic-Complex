import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { bridgeFailure } from '../../domain/errorText';
import { toast } from '../../shell/toast';
import { Btn, ErrBar } from '../../ui';

/** config.json does not load and why, with the key that opens it. */
export function ConfigErrorBar() {
  const { t } = useTranslation(['settings', 'surfaces']);
  const rt = useRuntimeSnapshot();
  const open = () =>
    void getBridge().app.action('open_config').then(
      () => toast(t('page.configOpened')),
      (e: unknown) => (bridgeFailure(e).code === 'not_implemented' ? toast(t('page.configCannotOpen'), { severity: 'warning' }) : toast(t('page.configOpenFailed'), { severity: 'danger' })),
    );
  return (
    <ErrBar
      message={t(rt?.config_error == null ? 'page.configBroke' : 'surfaces:console.configReadFailed')}
      detail={rt?.config_error ?? rt?.config_broke ?? undefined}
      extra={
        <Btn go onClick={open}>
          {t('page.openConfig')}
        </Btn>
      }
    />
  );
}
