import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdArguments, agentdEnv, HealthWatch } from '../src/common/agentd.ts';
import { parseConfig } from '../src/common/config.ts';

const config = (o: Record<string, unknown> = {}) => parseConfig(JSON.stringify({
  agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], support_dir: '/s',
  agentd_state_dir: '/st', ...o,
}), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });

test('an agentd that answers nothing for 15 s or is not ready within 90 s is killed; one that is still starting is not', () => {
  const starting = { kind: 'starting' as const, stage: 'memory' }, silent = { kind: 'unreachable' as const };
  const hung = new HealthWatch();
  assert.equal(hung.observe(starting, 4).action, 'wait');
  assert.equal(hung.observe(silent, 18.9).action, 'wait');
  assert.equal(hung.observe(silent, 19).action, 'kill');
  const slow = new HealthWatch();
  for (let t = 10; t < 90; t += 10) assert.equal(slow.observe(starting, t).action, 'wait');
  assert.equal(slow.observe(starting, 90).action, 'kill');
});

test('her words go only to the selected voice service, and each service has a key file of its own', () => {
  const services = { tts_api: { mode: 'local', url: 'http://127.0.0.1:9880', command: ['/g.sh'] },
    tts_openai: { mode: 'url', url: 'https://speech.example.com/v1' }, tts_breeze: { mode: 'url', url: 'http://127.0.0.1:8090' } };
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', platform: 'mac' as const, uid: 501 };
  for (const [voice_provider, active] of [['gsv_cpp', null], ['gsv_api', 'tts_api'], ['openai_speech', 'tts_openai'], ['breeze_api', 'tts_breeze']] as const) {
    const args = agentdArguments(config({ voice_provider, services }), ctx);
    for (const [id, { url }] of Object.entries(services)) {
      assert.equal(args.includes(url), id === active, `${voice_provider} ${id}`);
      assert.equal(args[args.indexOf(`--${id}-token-file`) + 1], `/s/${id}-token`);
    }
  }
});

test('a built-in service is named to agentd by its flag, without an address', () => {
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', platform: 'mac' as const, uid: 501 };
  for (const id of ['motion', 'mocap']) {
    const flags = (record: object) => { const args = agentdArguments(config({ services: { [id]: record } }), ctx); return [args.includes(`--${id}-app`), args.includes(`--${id}-url`)]; };
    assert.deepEqual([flags({ mode: 'app' }), flags({ mode: 'url', url: 'http://gpu-box:1' }), flags({ mode: 'off' })], [[true, false], [false, true], [false, false]], id);
  }
});

test('agentd uses the system proxy in place of the inherited one, and reaches loopback and the services\' hosts directly', () => {
  const services = { motion: { mode: 'url', url: 'http://gpu-box:48830' }, tts_api: { mode: 'local', url: 'http://127.0.0.1:9888', command: ['/g.sh'] } };
  const inherited = { PATH: '/bin', http_proxy: 'http://old:1', no_proxy: '.corp', ALL_PROXY: 'socks5://old:3' };
  const env = agentdEnv(config({ services }), inherited, 'http://proxy:8080');
  assert.deepEqual([env.PATH, env.HTTP_PROXY, env.HTTPS_PROXY, env.http_proxy, env.ALL_PROXY], ['/bin', 'http://proxy:8080', 'http://proxy:8080', undefined, undefined]);
  assert.deepEqual(env.NO_PROXY!.split(',').sort(), ['.corp', '127.0.0.1', '::1', 'gpu-box', 'localhost']);
  assert.equal(agentdEnv(config(), inherited, '').http_proxy, 'http://old:1');
});
