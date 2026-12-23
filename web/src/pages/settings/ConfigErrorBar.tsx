import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { bridgeFailure } from '../../domain/errorText';
import { toast } from '../../shell/toast';
import { Btn, ErrBar } from '../../ui';

/** config.json cannot be read, with the key that opens it. `error`: why the app started without it (`config_error`); null, it broke since. */
export function ConfigErrorBar({ error }: { error: string | null }) {
  const { t } = useTranslation(['settings', 'surfaces']);
  const open = () =>
    void getBridge().app.action('open_config').then(
      () => toast(t('page.configOpened')),
      (e: unknown) => (bridgeFailure(e).code === 'not_implemented' ? toast(t('page.configCannotOpen'), { severity: 'warning' }) : toast(t('page.configOpenFailed'), { severity: 'danger' })),
    );
  return (
    <ErrBar
      message={error === null ? t('page.nativeRo') : t('surfaces:console.configReadFailed')}
      detail={error ?? undefined}
      extra={
        <Btn go onClick={open}>
          {t('page.openConfig')}
        </Btn>
      }
    />
  );
}
