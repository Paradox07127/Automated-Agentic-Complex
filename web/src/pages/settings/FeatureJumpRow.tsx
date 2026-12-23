import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { pluginKey } from '../../shell/plugins';
import { Btn } from '../../ui';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import { SetRow } from './SetRow';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

/** One row that opens a plug-in's details on 功能; `id` tells apart two jumps to one plug-in on a tab. */
export function FeatureJumpRow({ plugin, title, id = `feature-${plugin}`, desc, subtitle }: { plugin: PluginId; title: string; id?: string; desc?: string; subtitle?: ReactNode }) {
  const { t } = useTranslation('settings');
  const { goRow } = useSettings();
  return (
    <SetRow
      id={id}
      title={title}
      subtitle={subtitle}
      desc={desc ?? t('featureBoard.jump.desc', { name: labelOf(pluginKey(plugin)) })}
      control={
        <Btn size="sm" go onClick={() => goRow(pluginKey(plugin))}>
          {t('featureBoard.jump.go')}
        </Btn>
      }
    />
  );
}
