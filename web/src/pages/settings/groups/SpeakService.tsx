import { useState } from 'react';
import { AgentdCallError, saveVoiceToken, testVoice } from '../../../bridge/agentd';
import { Btn, Field } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { SERVICE_NAME } from '../servicesDraft';
import { SetRow } from '../SetRow';

/** POST /voice/test `reason` → what the test row says. */
function voiceTestFailure(reason: string | null): string {
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (reason === 'http_401') return '令牌无效';
  if (status) return `服务返回状态码 ${status}`;
  const text: Record<string, string> = { invalid_url: '地址格式无效：须以 http:// 或 https:// 开头', unreachable: '无法连接', bad_stream: '返回值非有效语音流', timeout: '请求超时', no_voice: '当前角色没有声线' };
  return text[reason ?? ''] ?? '测试未通过';
}

/** 测试连接 of the voice provider in use (settings and the guide), with `token` when one is on screen. `pending`: the card has a
 *  draft, so the running address is not the one shown; `waiting`: the interface shown runs only after a backend restart. */
export function VoiceTestRow({ token, pending = false, waiting = false, indent }: { token: string; pending?: boolean; waiting?: boolean; indent?: boolean }) {
  const { agentdOff } = useSettings();
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const runTest = async () => {
    setTesting(true);
    const t = token.trim();
    try {
      const r = await testVoice(t ? { token: t } : {});
      setTest({ ok: r.ok, text: r.ok ? `通过 │ 首包延迟 ${r.first_audio_ms} ms` : voiceTestFailure(r.reason) });
    } catch (e) {
      setTest({ ok: false, text: e instanceof AgentdCallError && e.code === 'no_tts' ? '语音合成未启用' : failure(e).text });
    }
    setTesting(false);
  };
  return (
    <SetRow
      id="ttsTest"
      title="测试连接"
      indent={indent}
      control={
        <>
          {waiting ? (
            <StatusLamp size="sm" state="waiting" label="重启后台后生效" />
          ) : (
            <>
              {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
              <Btn loading={testing} disabled={agentdOff || pending} disabledReason={agentdOff ? '后台服务未运行' : '请先点击底部「应用」保存上方更改'} onClick={() => void runTest()}>
                测试
              </Btn>
            </>
          )}
        </>
      }
    />
  );
}

/**
 * A voice interface's token (the OpenAI one's API Key) and test: the token goes to agentd and is never read back; the test may
 * try the one on screen. Both act on the running address, so they wait while the card has a draft.
 */
export function TtsSecretRows({ pending, waiting = false, service = 'tts' }: { pending: boolean; waiting?: boolean; service?: 'tts' | 'tts_api' | 'tts_openai' }) {
  const { model, agentdOff, diag, reload } = useSettings();
  const [token, setToken] = useState('');
  const what = service === 'tts_openai' ? 'API Key' : '令牌';

  const saveToken = () =>
    void saveVoiceToken(token.trim(), service === 'tts' ? undefined : service).then(
      () => {
        setToken('');
        reload('diag');
        model.notify({ message: `${what}已保存`, severity: 'success' });
      },
      (e) => model.notify({ message: `未能保存${what}：${failure(e).text}`, severity: 'danger', persistent: true }),
    );

  return (
    <>
      <SetRow
        id="ttsToken"
        title={what}
        desc={diag.voiceTokenSet ? `${what}已保存` : `${what}仅保存于后台服务，不予回显`}
        info={`${what}仅保存于后台服务；更改${SERVICE_NAME[service]}地址后将自动清除旧${what}。`}
        control={
          <>
            <Field type="password" label={what} placeholder={`粘贴${what}`} value={token} disabled={agentdOff} onChange={setToken} />
            <Btn disabled={agentdOff || !token.trim() || pending} disabledReason={pending ? '请先点击底部「应用」保存上方更改' : undefined} onClick={saveToken}>
              保存
            </Btn>
          </>
        }
      />
      <VoiceTestRow token={token} pending={pending} waiting={waiting} />
    </>
  );
}
