import { useEffect, useRef } from 'react';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';

/** 停止桌面播放: stops what the desktop plays; a refusal is said in a toast. Resolves whether it stopped. */
export const stopDesk = (): Promise<boolean> =>
  getBridge()
    .avatar.stopAction()
    .then(
      () => true,
      (e: unknown) => {
        const code = (e as { code?: string } | null)?.code;
        toast(i18next.t('mmd:page.stopFailed', { reason: i18next.t(code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse') }), { severity: 'danger' });
        return false;
      },
    );

/** While 舞蹈 is `on`, follows what the desktop plays; when it turns off, a dance still playing there stops as with 停止桌面播放. */
export function useDanceOffStops(on: boolean): void {
  const playing = useRef<string | null>(null);
  useEffect(() => (on ? getBridge().avatar.onActionProgress((p) => void (playing.current = p?.id ?? null)) : undefined), [on]);
  const was = useRef(on);
  useEffect(() => {
    if (was.current && !on && playing.current?.startsWith('mmd_')) void stopDesk();
    was.current = on;
  }, [on]);
}
