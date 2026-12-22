import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { refusal } from './labels';

/** 停止桌面播放: stops what the desktop plays; a refusal is said in a toast. Resolves whether it stopped. */
export const stopDesk = (): Promise<boolean> =>
  getBridge()
    .avatar.stopAction()
    .then(
      () => true,
      (e: unknown) => {
        toast(i18next.t('mmd:page.stopFailed', { reason: refusal(e) }), { severity: 'danger' });
        return false;
      },
    );
