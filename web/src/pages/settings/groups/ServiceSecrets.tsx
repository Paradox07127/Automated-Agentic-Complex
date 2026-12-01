import { useEffect, useState } from 'react';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Field } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { failure, readMocap, readMotion, saveMocap, saveMotion, testMocap, testModels, testMotion, type MocapHealth, type MocapSource, type MotionSource } from '../api';
import { useSettings } from '../ctx';
import { modelTestText } from '../fields';
import { Masked } from '../kit';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';

/** The motion service card's token (GET/PUT /motion/settings), sent once and never read back; it waits while the card has a draft. */
export function MotionTokenRow({ pending }: { pending: boolean }) {
  const { model, agentdOff } = useSettings();
  const motionOn = usePlugins().motion_generation;
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [src, setSrc] = useState<MotionSource | null>(null);
  const [token, setToken] = useState('');
  useEffect(() => {
    if (!motionOn) {
      setSrc(null);
      return;
    }
    let live = true;
    readMotion().then(
      (r) => live && setSrc(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [agentdOff, motionOn]);
  const save = (body: { token: string }, done: string, what: string) =>
    src &&
    void saveMotion({ backend: src.backend, ...body }).then(
      (r) => {
        setSrc(r);
        setToken('');
        model.notify({ message: done, severity: 'success' });
      },
      (e) => model.notify({ message: `${what}：${failure(e).text}`, severity: 'danger', persistent: true }),
    );
  const runTest = async () => {
    setTesting(true);
    try {
      const r = await testMotion();
      const details = [r.model, r.device, r.busy ? '忙碌' : null].filter(Boolean).join(' │ ');
      const message = r.ok ? ['连接和骨架格式通过', details].filter(Boolean).join(' │ ') : `连接测试失败（${r.reason ?? '未知原因'}）`;
      setTest({ ok: r.ok, text: message });
    } catch (e) {
      setTest({ ok: false, text: failure(e).text });
    } finally {
      setTesting(false);
    }
  };
  const off = agentdOff || src == null;
  return (
    <>
      <SetRow
        id="motionToken"
        title="令牌"
        desc={src == null ? '尚未读取后台服务配置' : '令牌仅保存于后台服务，不予回显；更换地址后须重新保存'}
        control={
          <>
            {src?.token_set && !token ? <Masked>已保存</Masked> : <Field type="password" label="动作服务令牌" placeholder="粘贴令牌" value={token} disabled={off} onChange={setToken} />}
            {src?.token_set && !token ? (
              <Btn disabled={off || pending} disabledReason={pending ? '请先点击底部「应用」保存上方更改' : undefined} onClick={() => save({ token: '' }, '已删除动作服务令牌', '未能删除令牌')}>
                移除
              </Btn>
            ) : (
              <Btn disabled={off || !token.trim() || pending} disabledReason={pending ? '请先点击底部「应用」保存上方更改' : undefined} onClick={() => save({ token: token.trim() }, '令牌已保存', '未能保存令牌')}>
                保存
              </Btn>
            )}
          </>
        }
      />
      <SetRow
        id="svc_motion_test"
        title="测试连接"
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={off || pending} onClick={() => void runTest()}>测试连接</Btn>
          </>
        }
      />
    </>
  );
}

/** The mocap service card's token (`GET`/`PUT /mocap/settings`) and connection test (`GET /mocap/health`). */
export function MocapTokenRow({ pending }: { pending: boolean }) {
  const { model, ro, agentdOff } = useSettings();
  const mocapOn = usePlugins().motion_capture;
  const [src, setSrc] = useState<MocapSource | null>(null);
  const [token, setToken] = useState('');
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!mocapOn) {
      setSrc(null);
      return;
    }
    let live = true;
    readMocap().then(
      (r) => live && setSrc(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [agentdOff, mocapOn]);

  const save = (body: { token: string }, done: string, what: string) =>
    src &&
    void saveMocap({ engine: src.engine, ...body }).then(
      (r) => {
        setSrc(r);
        setToken('');
        model.notify({ message: done, severity: 'success' });
      },
      (e) => model.notify({ message: `${what}：${failure(e).text}`, severity: 'danger', persistent: true }),
    );

  const runTest = async () => {
    setTesting(true);
    try {
      const r: MocapHealth = await testMocap();
      const suffix = r.service_backend ? ` │ ${r.service_backend}${r.device ? ` (${r.device})` : ''}` : '';
      setTest({ ok: r.ok, text: r.ok ? `已连通${suffix}` : `未能连通：${r.reason ?? '未知原因'}` });
    } catch (e) {
      setTest({ ok: false, text: `未能连通：${failure(e).text}` });
    }
    setTesting(false);
  };

  const off = agentdOff || src == null;
  return (
    <>
      <SetRow
        id="mocapToken"
        title="令牌"
        desc={src == null ? '尚未读取后台服务配置' : '令牌仅保存于后台服务，不予回显；更换地址后须重新保存'}
        control={
          <>
            {src?.token_set && !token ? <Masked>已保存</Masked> : <Field type="password" label="动捕服务令牌" placeholder="粘贴令牌" value={token} disabled={off} onChange={setToken} />}
            {src?.token_set && !token ? (
              <Btn disabled={off || pending} disabledReason={pending ? '请先点击底部「应用」保存上方更改' : undefined} onClick={() => save({ token: '' }, '已删除动捕服务令牌', '未能删除令牌')}>
                移除
              </Btn>
            ) : (
              <Btn disabled={off || !token.trim() || pending} disabledReason={pending ? '请先点击底部「应用」保存上方更改' : undefined} onClick={() => save({ token: token.trim() }, '令牌已保存', '未能保存令牌')}>
                保存
              </Btn>
            )}
          </>
        }
      />
      <SetRow
        id="svc_mocap_test"
        title="测试连接"
        desc={pending ? '请先点击底部「应用」保存上方更改后再测试' : undefined}
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={ro || agentdOff || !mocapOn || pending} disabledReason={!mocapOn ? '视频动捕未开启' : '请先点击底部「应用」保存上方更改'} onClick={() => void runTest()}>
              测试
            </Btn>
          </>
        }
      />
    </>
  );
}

/** The compatible API card's key (agentd's `compatible` connection) and a test, which runs Pi's own connection: only while Pi uses it. */
export function LlmSecretRows({ pending }: { pending: boolean }) {
  const { model, ro, agentdOff, models } = useSettings();
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const inUse = model.vals.kernel === 'pi' && models?.provider === 'compatible';
  const runTest = async () => {
    setTesting(true);
    try {
      const r = await testModels();
      setTest({ ok: r.ok, text: `已连通 │ ${modelTestText(r)}` });
    } catch (e) {
      setTest({ ok: false, text: `未能连通：${failure(e).text}` });
    }
    setTesting(false);
  };
  return (
    <>
      <SetRow
        id="svc_llm_key"
        title="API Key"
        desc={keyNote(models?.backends.compatible?.has_key === true)}
        control={<ApiKeyControl provider="compatible" label="自建模型接口 API Key" pending={pending} />}
      />
      <SetRow
        id="svc_llm_test"
        title="测试连接"
        desc={inUse ? (pending ? '请先点击底部「应用」保存上方更改后再测试' : undefined) : '需将执行内核设为 Pi 且模型提供方选择「兼容 API」后方可测试'}
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={ro || agentdOff || !inUse || pending} disabledReason={inUse ? '请先点击底部「应用」保存上方更改' : 'Pi 当前未使用该接口'} onClick={() => void runTest()}>
              测试
            </Btn>
          </>
        }
      />
    </>
  );
}
