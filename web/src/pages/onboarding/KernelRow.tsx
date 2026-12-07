import { useTranslation } from 'react-i18next';
import { Select } from '../../ui';
import { labelOf } from '../settings/registry';
import { SetRow } from '../settings/SetRow';
import { backendReachable } from './useGuideBackend';
import { kernelId, type GuideSettings } from './useGuideSettings';

/** 执行内核: Pi inside the app, or a kernel the user already signed in to on this machine; only when there is such a kernel. */
export function KernelRow({ g }: { g: GuideSettings }) {
  const { t } = useTranslation('onboarding');
  const { kernels, kernel, pickKernel } = g;
  if (kernels.length === 0 && kernel === 'pi') return null;
  const options: Array<{ value: string; label: string }> = [{ value: 'pi', label: t('kernel.pi') }, ...kernels.map((k) => ({ value: kernelId(k), label: t('kernel.local', { name: k.name }) }))];
  if (!options.some((o) => o.value === kernel)) options.push({ value: kernel, label: g.service ?? kernel });
  return (
    <SetRow
      id="kernel"
      title={labelOf('kernel')}
      control={<Select label={labelOf('kernel')} value={kernel} options={options} disabled={!backendReachable(g.backendStatus)} onChange={pickKernel} />}
    />
  );
}
