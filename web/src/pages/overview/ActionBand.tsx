import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { useHotkeyLabels } from '../../domain/hotkeys';
import { look, openQuickInput, useDesktopOff } from '../../shell/desktopOps';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn } from '../../ui';
import { useInfoIn } from './MissionFx';
import styles from './Page.module.css';

/** The shell opens the command palette on ⌘K; the button sends the same key. */
const openPalette = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));

/** 常用操作，放在外壳的深色底部操作条里：快速输入、屏幕识读（屏幕识读插件关着时禁用，带已关闭原因）、命令面板。 */
export function ActionBand() {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const off = useDesktopOff();
  const keys = useHotkeyLabels();
  const plugins = usePlugins();
  const ref = useInfoIn<HTMLDivElement>();
  return (
    <div ref={ref} className={styles.act} role="toolbar" aria-label={t('actionBand.label')} data-g="actions">
      <Btn variant="ghost" kbd={keys.hk_quick} disabled={!!off.quickInput} disabledReason={off.quickInput} onClick={() => void openQuickInput()}>
        {t('actionBand.quickInput')}
      </Btn>
      <Btn variant="ghost" icon="look" kbd={keys.hk_look} disabled={!plugins.screen_reading || !!off.look} disabledReason={plugins.screen_reading ? off.look : offReason('screen_reading')} onClick={() => void look()}>
        {t('plugins:screen_reading')}
      </Btn>
      <Btn variant="ghost" kbd={keyText('⌘K')} onClick={openPalette}>
        {t('common:nav.quickSearch')}
      </Btn>
    </div>
  );
}
