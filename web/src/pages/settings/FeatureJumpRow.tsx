import { useTranslation } from 'react-i18next';
import { pluginKey, type PluginId } from '../../shell/plugins';
import { Btn } from '../../ui';
import { useSettings } from './ctx';
import { SetRow } from './SetRow';

/** Where a plug-in's own rows stood on a 设置 tab: one row that opens its details on 功能, where they are set. */
export function FeatureJumpRow({ plugin, title }: { plugin: PluginId; title: string }) {
  const { t } = useTranslation('settings');
  const { goRow } = useSettings();
  return (
    <SetRow
      id={`feature-${plugin}`}
      title={title}
      control={
        <Btn go onClick={() => goRow(pluginKey(plugin))}>
          {t('featureBoard.jump.go')}
        </Btn>
      }
    />
  );
}
