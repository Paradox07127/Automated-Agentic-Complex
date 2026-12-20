// 「让角色看看」: POST /say/look/preview's masked items and POST /say/look's answer.
// `demo=look-fail`: /say/look answers auth_expired; `demo=look-off`: generation is unavailable, so the look is off.
import type { MockRoute } from './types';
import { hashQuery } from '../ui/pageQuery';

/** `GET /capabilities` items the look demos change. */
export const lookDemoItems = () => (hashQuery().get('demo') === 'look-off' ? { generation: { state: 'unavailable', reason: 'sign_in_required' } } : {});

export const routes: MockRoute[] = [
  {
    method: 'POST',
    path: '/say/look/preview',
    handler: () => ({
      status: 200,
      body: {
        items: [
          { id: 'error', text: 'speech_failed\n语音合成服务连不上\ntimeout from [已遮蔽:地址]' },
          { id: 'records', text: '14:02 agentd speech_failed timeout\n14:20 agentd speech_failed timeout' },
          { id: 'app', text: 'version 1.4.2\nos macOS 27.2\nagentd: running\nrenderer: running' },
          { id: 'status', text: 'generation: configured\nmouth: ready\nvoice: degraded (unreachable)\nplug-ins on: light_ai, voice' },
          { id: 'manual', text: '语音合成服务连不上\n检查「功能 › 语音」的地址是否能连上\nactions: retest_voice, open_voice_settings' },
        ],
      },
    }),
  },
  {
    method: 'POST',
    path: '/say/look',
    handler: () =>
      hashQuery().get('demo') === 'look-fail'
        ? { status: 400, body: { error: 'auth_expired' } }
        : {
            status: 200,
            body: { text: '服务那边两天前还好好的，这一小时每次都超时，多半是那台机器没开或者地址换了。先重新测试一下连接，不通的话去看看地址。', actions: ['retest_voice', 'open_voice_settings'] },
          },
  },
];
