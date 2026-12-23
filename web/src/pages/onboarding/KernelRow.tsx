import { useTranslation } from 'react-i18next';
import type { VisualStateKey } from '../../domain/states';
import { InfoTip } from '../../ui';
import { StatusLamp } from '../../ui/game';
import type { LocalKernel } from '../settings/api';
import { KERNEL_LABEL } from '../settings/fields';
import { labelOf } from '../settings/registry';
import band from '../settings/band.module.css';
import { backendReachable } from './useGuideBackend';
import styles from './Steps.module.css';
import { kernelId, type GuideSettings } from './useGuideSettings';

const LOCAL: ReadonlyArray<Pick<LocalKernel, 'backend' | 'acp_agent' | 'name'>> = [
  { backend: 'codex', acp_agent: null, name: KERNEL_LABEL.codex! },
  { backend: 'claude', acp_agent: null, name: KERNEL_LABEL.claude! },
  { backend: 'acp', acp_agent: 'deepseek-harness', name: 'DeepSeek Harness' },
];

interface Choice {
  value: string;
  label: string;
  /** The line under the name: whether it can be used. */
  state?: { tone: VisualStateKey; text: string };
  disabled?: boolean;
}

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
  const name = options.find((o) => o.value === kernel)!.label;
  const off = !backendReachable(g.backendStatus) || g.picking;
  return (
    <>
      <div className={styles.choices} role="radiogroup" aria-label={labelOf('kernel')}>
        {options.map((o) => (
          <button key={o.value} type="button" role="radio" aria-checked={o.value === kernel} disabled={off || o.disabled} className={styles.choice} onClick={() => o.value !== kernel && pickKernel(o.value)}>
            <b>{o.label}</b>
            {o.state && <StatusLamp size="sm" wrap state={o.state.tone} label={o.state.text} />}
          </button>
        ))}
      </div>
      <div className={band.fold}>
        {kernel === 'pi' ? t('kernel.whoPi') : t('kernel.whoLocal', { name })}
        <InfoTip>{t('kernel.localInfo')}</InfoTip>
      </div>
    </>
  );
}
