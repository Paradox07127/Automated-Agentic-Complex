import { useTranslation } from 'react-i18next';
import type { VisualStateKey } from '../../domain/states';
import { guideUrl } from '../../features/codex/site';
import { Btn, InfoTip } from '../../ui';
import { KERNEL_LABEL } from '../settings/fields';
import { labelOf } from '../settings/registry';
import band from '../settings/band.module.css';
import { Choices, type Choice } from './Choices';
import { backendReachable } from './useGuideBackend';
import { kernelId, type GuideSettings, type LocalKernel } from './useGuideSettings';

const LOCAL: ReadonlyArray<Pick<LocalKernel, 'backend' | 'acp_agent' | 'name'>> = [
  { backend: 'codex', acp_agent: null, name: KERNEL_LABEL.codex! },
  { backend: 'claude', acp_agent: null, name: KERNEL_LABEL.claude! },
  { backend: 'acp', acp_agent: 'deepseek-harness', name: 'DeepSeek Harness' },
];
const TONE: Record<LocalKernel['state'], VisualStateKey> = { ready: 'ok', signed_out: 'waiting', unsupported: 'stopped', missing: 'stopped' };

/** 内核: Pi inside the app and the three kernels it can drive on this machine, each with whether it can be used; the picked one's is read
 *  live, as a sign-in in the app does not show in this machine's own. */
export function KernelRow({ g }: { g: GuideSettings }) {
  const { t } = useTranslation('onboarding');
  const { kernels, kernel, pickKernel } = g;
  const state = (k: LocalKernel['state']) => ({ tone: TONE[k], text: t(`kernel.state.${k}`) });
  const options: Choice[] = [
    { value: 'pi', label: t('kernel.pi'), state: g.piConnected ? state('ready') : { tone: 'waiting', text: t('kernel.needsAccount') } },
    ...LOCAL.map((k) => {
      const id = kernelId(k);
      const found = kernels?.find((x) => kernelId(x) === id);
      const now = id === kernel && g.connected ? 'ready' : id === kernel && g.signsIn ? 'signed_out' : found?.state;
      // Ready on this machine's list means its own login; one the app signed in is plain 可用.
      const own = now === 'ready' && found?.state === 'ready';
      return {
        value: id,
        label: k.name,
        state: own ? { tone: TONE.ready, text: t('kernel.state.readyOwn') } : now ? state(now) : { tone: 'idle' as const, text: t(kernels === null ? 'kernel.checking' : 'kernel.unread') },
        disabled: now !== 'ready' && now !== 'signed_out',
      };
    }),
  ];
  if (!options.some((o) => o.value === kernel)) options.push({ value: kernel, label: g.service ?? kernel });
  const name = options.find((o) => o.value === kernel)?.label ?? kernel;
  return (
    <>
      <Choices label={labelOf('kernel')} value={kernel} options={options} disabled={!backendReachable(g.backendStatus) || g.picking} onChange={pickKernel} />
      <div className={band.fold}>
        {kernel === 'pi' ? t('kernel.whoPi') : t('kernel.whoLocal', { name })}
        <InfoTip>{t('kernel.localInfo')}</InfoTip>
        {/* The guide window's surface has no open.url; its web guard hands a window.open to the system browser. */}
        <Btn size="sm" variant="link" onClick={() => window.open(guideUrl('local-models'), '_blank', 'noreferrer')}>
          {t('kernel.localGuide')}
        </Btn>
      </div>
    </>
  );
}
