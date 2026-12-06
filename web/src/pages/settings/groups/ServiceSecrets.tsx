import { useEffect, useState } from 'react';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Field, Switch } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { failure, readMocap, readMotion, saveMocap, saveMotion, testMocap, testModels, testMotion, type MocapHealth, type MocapSource, type MotionSource } from '../api';
import { useSettings } from '../ctx';
import { modelTestText } from '../fields';
import { Masked } from '../kit';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';

/** POST /motion/test `reason` → what the test row says. */
function motionTestFailure(reason: string | undefined): string {
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (reason === 'http_401') return '令牌无效';
  if (reason === 'http_503') return '服务繁忙';
  if (status) return `服务返回状态码 ${status}`;
  const text: Record<string, string> = {
    unreachable: '无法连接',
    timeout: '请求超时',
    no_service: '未配置动作服务',
    ensure_failed: '未能启动动作服务',
    unsupported_motion_format: '服务未声明兼容的动作格式',
    invalid_motion_skeleton: '骨架格式无效',
    invalid_motion_format: '返回值非有效动作数据',
    retarget_failed: '未能重定向到当前角色',
  };
  return text[reason ?? ''] ?? '测试未通过';
}

/** The motion service card's token (GET/PUT /motion/settings), sent once and never read back; it waits while the card has a draft.
 *  The test may try the token on screen. */
export function MotionTokenRow({ pending, configured = true }: { pending: boolean; configured?: boolean }) {
  const { model, agentdOff } = useSettings();
  const motionOn = usePlugins().motion_generation;
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [savingBackend, setSavingBackend] = useState(false);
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
  const toggleBackend = (on: boolean) => {
    if (!src) return;
    setSavingBackend(true);
    void saveMotion({ backend: on ? 'generated' : 'game' })
      .then(
        (r) => {
          setSrc(r);
          model.notify({ message: on ? '已开启对话实时动作生成' : '已切换为仅使用角色自带动作', severity: 'success' });
        },
        (e) => model.notify({ message: `未能更新动作生成设置：${failure(e).text}`, severity: 'danger', persistent: true }),
      )
      .finally(() => setSavingBackend(false));
  };
  const runTest = async () => {
    setTesting(true);
    const t = token.trim();
    try {
      const r = await testMotion(t ? { token: t } : {});
      setTest({ ok: r.ok, text: r.ok ? ['通过', `生成延迟 ${r.total_ms} ms`, r.model, r.device].filter(Boolean).join(' │ ') : motionTestFailure(r.reason) });
    } catch (e) {
      setTest({ ok: false, text: failure(e).text });
    } finally {
      setTesting(false);
    }
  };
  const off = agentdOff || src == null;
  const backendReason = !motionOn
    ? '需先在「能力 › 动作生成」开启功能'
    : pending
      ? '请先点击底部「应用」保存上方更改'
      : !configured
        ? '需先在上方配置并应用动作服务'
        : off
          ? '尚未读取后台服务配置'
          : undefined;
  const backendDesc = !motionOn
    ? '需先在「能力 › 动作生成」开启功能'
    : !configured
      ? '需先在上方配置并应用动作服务'
      : src == null
        ? '尚未读取后台服务配置'
        : src.backend === 'generated'
          ? '已开启：对话中角色库未覆盖的动作将由动作服务实时生成'
          : '关闭：对话仅使用角色自带动作，动作服务仅用于手动试播';
  return (
    <>
      <SetRow
        id="motionBackend"
        title="对话实时动作生成"
        desc={backendDesc}
        info="开启后，模型可在合适语境输出动作标记；已有的角色原片动作仍优先播放，断线或超时自动回退。"
        control={
          <Switch
            label="对话实时动作生成"
            checked={src?.backend === 'generated'}
            disabled={off || !configured || pending || savingBackend}
            disabledReason={backendReason}
            onChange={toggleBackend}
          />
        }
      />
      <SetRow
        id="motionToken"
        title="令牌"
        desc={src == null ? '尚未读取后台服务配置' : '令牌仅保存于后台服务，不予回显'}
        info="令牌仅保存于后台服务；更改动作服务地址后将自动清除旧令牌。"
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
        desc={pending ? '请先点击底部「应用」保存上方更改后再测试' : undefined}
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={off || !configured || pending} disabledReason={backendReason} onClick={() => void runTest()}>测试连接</Btn>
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
