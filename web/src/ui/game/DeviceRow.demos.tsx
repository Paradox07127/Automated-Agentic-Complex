import { Btn } from '../Btn';
import { ReadTick } from './Readout';
import type { DeviceRowProps } from './DeviceRow';

const noop = () => undefined;

export const DeviceRowDemos: Array<{ name: string; props: DeviceRowProps }> = [
  {
    name: 'ok',
    props: {
      icon: 'hub', name: '后台服务', sub: 'agentd │ 运行 3 小时', state: 'ok', stateLabel: '运行中', why: '连接正常',
      reads: (
        <>
          <ReadTick value="3.2" unit="%" label="CPU" />
          <ReadTick value="412" unit="MB" label="内存" tone="ink" />
        </>
      ),
      go: { label: '去进程', onClick: noop },
    },
  },
  {
    name: 'failed',
    props: {
      icon: 'voice', name: '语音', sub: '127.0.0.1:9880', state: 'broken', stateLabel: '连不上', why: '最后一次 14:20 超时',
      actions: <Btn size="sm" variant="secondary" onClick={noop}>重新连接</Btn>, micro: 'VOICE LINK', child: 'last',
      go: { label: '设置 › 功能 › 语音', external: true, onClick: noop },
    },
  },
  { name: 'dim', props: { icon: 'kernel', name: '角色内核', sub: 'pi', state: 'idle', stateLabel: '读不到', why: '后台服务未运行', reads: <ReadTick value="—" label="可用能力" />, child: 'mid', dim: true } },
  { name: 'warning', props: { icon: 'radio', name: '主动发言', state: 'warning', stateLabel: '注意', why: '今天挡下 4 次', reads: <ReadTick value="6" unit="/8" label="今天" tone="warn" />, go: { label: '去内部状态', onClick: noop } } },
];
