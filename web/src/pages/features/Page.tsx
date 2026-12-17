import { useDemo } from '../../shell/demo';
import { SettingsBody } from '../settings/Page';

/** 功能: every plug-in's card in one place, under the sections 设置 used to hold them in; switch, state, 打开 and 细项 on each. */
export function FeaturesPage() {
  const { demo } = useDemo();
  return <SettingsBody key={demo ?? 'none'} features />;
}
