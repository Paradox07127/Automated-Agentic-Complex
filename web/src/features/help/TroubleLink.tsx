import { useTranslation } from 'react-i18next';
import { Btn } from '../../ui';
import { openHelp } from './open';

/** A failure's way into its article under 公告 › 排障; it goes after the keys that fix the failure. */
export function TroubleLink({ entry }: { entry: 'model-offline' | 'no-voice' }) {
  const { t } = useTranslation('features');
  return (
    <Btn variant="link" onClick={() => openHelp({ entryId: entry })}>
      {t('help.troubleLink')}
    </Btn>
  );
}
