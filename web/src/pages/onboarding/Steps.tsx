import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { OnboardingStep } from '../../bridge';
import { tKey } from '../../i18n';
import { hotkeyText } from '../../bridge/platformText';
import { gameClips } from '../../design/gameClips.generated';
import type { VisualStateKey } from '../../domain/states';
import { runtimeKind } from '../../domain/runtimeError';
import { voiceLamp, voiceSource } from '../../domain/voiceState';
import { ImportRun } from '../../features/character/ImportRun';
import { useImportState } from '../../features/character/useImportState';
import { usePlugins } from '../../shell/plugins';
import { settled } from '../../shell/toast';
import { Btn, CharacterArt, ErrBar, Field, Icon, PageEmpty, Select, Spinner, useGameClip } from '../../ui';
import { GameFrame, StatusLamp } from '../../ui/game';
import { failure, readCatalog, saveModels } from '../settings/api';
import { cleanApiUrl, cleanModelId, cleanSecret, pasteCleaned } from '../settings/cleanInput';
import { Band } from '../settings/Band';
import { useControls } from '../settings/controls';
import { SettingsCtx, useSettings } from '../settings/ctx';
import { COMPATIBLE_THINKING, effortOptions, listsOwnModels, modelOptions, SVC, thinkOptions } from '../settings/fields';
import { capsOf } from '../settings/groups/Keys';
import { KernelLoginRow } from '../settings/groups/KernelLogin';
import { useKernelModels } from '../settings/groups/KernelModels';
import { ChatgptRow } from '../settings/groups/ModelChatgpt';
import { OwnModelRows } from '../settings/groups/OwnModel';
import { KeyCell, Masked } from '../settings/kit';
import type { PermRow } from '../settings/perms';
import { labelOf } from '../settings/registry';
import { SetRow } from '../settings/SetRow';
import { Slab } from '../settings/Slab';
import type { ModelProvider, WireCatalog } from '../settings/wire';
import { backendIndicator } from './copy';
import { GuideCard } from './GuideCard';
import { KernelRow } from './KernelRow';
import { blockerText, type GuideSettings } from './useGuideSettings';
import { backendReachable } from './useGuideBackend';
import type { GuideVoice } from './useGuideVoice';
import { baseText } from './StepVoice';
import type { Desk, Onboarding } from './useOnboarding';
import styles from './Steps.module.css';

/** The media frame of a step; the step's number is the tabs' and the card's. */
export function Frame({ n, children }: { n: OnboardingStep; children: ReactNode }) {
  return (
    <div className={styles.frame} data-g="frame" data-step={n}>
      <GameFrame variant="media">
        <div className={styles.media} data-g="media">
          {children}
        </div>
      </GameFrame>
    </div>
  );
}
const DESK: Record<Desk, VisualStateKey> = { unread: 'idle', appearing: 'waiting', here: 'ok', hidden: 'stopped', text: 'idle', offline: 'broken' };

const QUALITIES = ['ultra', 'high', 'medium', 'low', 'light'] as const;

/** 角色: the roster as standing figures the content area's height (a cell switches her; the picked one says whether she is on the
 *  desktop), 导入角色 as the last cell, the drawing quality under them. */
export function StepChar({ o }: { o: Onboarding }) {
  const { t } = useTranslation(['onboarding', 'common']);
  const controls = useControls();
  const quality = String(useSettings().model.value('rnd.quality') ?? '');
  const list = o.characters ?? [];
  const importing = useImportState();
  const importingPackage = importing.running && importing.kind === 'package';
  // charListIn on the roster and charRowIn on its cells, as the game's character list comes in.
  const roll = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.charListIn, roll, { autoplay: true });
  useGameClip(gameClips.charRowIn, roll, { autoplay: true });
  // A newly picked one, an imported one too, comes into sight; the roster's first read leaves the scroll as it is.
  const picked = o.current?.id ?? null;
  const was = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (o.characters === null) return;
    if (was.current !== undefined && picked !== null && picked !== was.current) roll.current?.querySelector('[aria-checked="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    was.current = picked;
  }, [picked, o.characters]);
  return (
    <div ref={roll} className={styles.roll}>
      {o.rosterError && <ErrBar message={o.rosterError} onRetry={o.readCharacters} />}
      {list.length === 0 ? (
        o.characters && !o.rosterError && (
          <PageEmpty mark={<Icon name="user" />} title={t('char.none')} desc={t('char.noneDesc')}>
            <Btn variant="secondary" size="lg" disabled={importing.running} loading={o.packagePicking} onClick={o.importPackage}>
              {t('char.importPack')}
            </Btn>
          </PageEmpty>
        )
      ) : (
        <div className={styles.roster} role="radiogroup" aria-label={t('char.rosterLabel')} data-g="root">
          {list.map((r) => (
            <button key={r.id} type="button" role="radio" aria-checked={r.active} className={styles.rc} data-g="row" title={r.name} onClick={() => !r.active && o.pick(r.id)}>
              <span className={styles.art}>
                <CharacterArt src={r.portrait ?? r.head} name={r.name} kind={r.portrait ? 'portrait' : 'head'} shape="bare" w={210} h={480} />
              </span>
              {r.active && (
                <span className={styles.chk} aria-hidden="true">
                  <Icon name="check" size={12} />
                </span>
              )}
              <b className={styles.nm}>{r.name}</b>
              <small className={styles.en} aria-hidden="true">
                {r.en}
              </small>
            </button>
          ))}
          <button type="button" className={styles.rc} data-add="" data-g="row" aria-label={t('char.importPack')} disabled={importing.running} aria-busy={o.packagePicking || undefined} onClick={o.importPackage}>
            <span className={styles.addTx}>
              {o.packagePicking ? <Spinner /> : '＋'}
              <br />
              {t('char.importPack')}
            </span>
          </button>
        </div>
      )}
      {importingPackage && <ImportRun state={importing} />}
      {o.current && o.current.renderEnabled !== false && (
        <SetRow
          id="rnd.quality"
          title={t('char.quality')}
          info={t('char.qualityTip')}
          control={controls.choice('rnd.quality', [...QUALITIES, ...(quality === 'custom' ? ['custom'] : [])].map((v) => ({ value: v, label: tKey(`settingsItems:options.render_quality.${v}`) })))}
        />
      )}
      {o.packageDialog}
    </div>
  );
}

/** One 模型服务 list: the main services, then Pi's catalog provider by provider (`PI` before its id). */
const GUIDE_SVC = SVC.filter((o) => o.value !== 'pi_catalog');
const PI = 'pi:';

/** The saved service's 模型 and 思考强度: its own /models once the account is there (ChatGPT, 兼容 API), else Pi's offline catalog; a model ID without a list.
 *  `missing` says on the row that no model holds 下一步; a list that could not be read says why instead, through `onFailed` on 完成 too. */
function ModelRows({ connected, missing, keys, failed, onFailed }: { connected: boolean; missing: boolean; keys: number; failed: string | null; onFailed: (reason: string | null) => void }) {
  const { t } = useTranslation('onboarding');
  const { model, models, ro } = useSettings();
  const c = useControls();
  const saved = models?.provider;
  // A list belongs to the service, the ChatGPT account and the key (`keys` counts the keys saved here) it was read with.
  const id = `${saved}:${models?.backends.pi_catalog?.pi_provider ?? ''}:${models?.chatgpt?.active ?? ''}:${keys}`;
  const [catalog, setCatalog] = useState<{ id: string; list: WireCatalog } | null>(null);
  const readable = saved !== undefined && (connected || !listsOwnModels(saved));
  useEffect(() => {
    onFailed(null);
    // Read again once agentd is back: a restart may have moved the service.
    if (!readable || ro) return;
    let live = true;
    readCatalog().then(
      (list) => live && setCatalog({ id, list }),
      (e: unknown) => live && onFailed(failure(e).reason),
    );
    return () => {
      live = false;
    };
  }, [readable, ro, id, onFailed]);
  const listed = readable && catalog?.id === id ? catalog.list.models : [];
  const picked = listed.find((m) => m.id === String(model.value('chatModel') ?? ''));
  const levels = saved === 'compatible' ? (model.value('reasoning') === true ? COMPATIBLE_THINKING : null) : picked?.reasoning ? picked.thinking_levels : null;
  return (
    <div className={styles.pair}>
    <SetRow
      id="chatModel"
      title={labelOf('chatModel')}
      desc={failed ? t('chat.modelsFailed', { reason: failed }) : missing ? blockerText('missing_model') : undefined}
      descTone={failed || missing ? 'attention' : undefined}
      control={listed.length ? c.select('chatModel', listed.map((m) => ({ value: m.id, label: m.name || m.id })), false, labelOf('chatModel')) : c.text('chatModel', labelOf('chatModel'), t('chat.modelId'), undefined, cleanModelId)}
    />
    {levels && <SetRow id="think" title={labelOf('think')} control={c.select('think', thinkOptions(levels))} />}
    </div>
  );
}

/** A kernel of this machine: its sign-in in the app while it has none, else the 模型 and 思考强度 it lists. */
function LocalRows({ g }: { g: GuideSettings }) {
  const { t } = useTranslation('onboarding');
  const { model, runtime, diag } = useSettings();
  const c = useControls();
  const { kernel } = g;
  const models = useKernelModels(g.connected ? [kernel] : [], [runtime?.wire.auth_source, diag.agentdStartedAt].join());
  const list = models.lists[kernel];
  const failed = models.failed[kernel];
  if (g.signsIn) return <KernelLoginRow backend={kernel === 'acp:deepseek-harness' ? 'deepseek' : kernel} />;
  if (!g.connected) return null;
  const picked = String(model.value('mainModel') ?? '');
  const effort = String(model.value('mainEffort') ?? '');
  return (
    <div className={styles.pair}>
      <SetRow
        id="mainModel"
        title={labelOf('chatModel')}
        desc={failed && t('chat.modelsFailed', { reason: failed })}
        descTone={failed ? 'attention' : undefined}
        control={failed ? c.text('mainModel', labelOf('chatModel'), t('chat.modelId'), undefined, cleanModelId) : c.select('mainModel', modelOptions(list ?? [], picked), !list, labelOf('chatModel'))}
      />
      <SetRow id="mainEffort" title={labelOf('think')} control={c.select('mainEffort', effortOptions(list ?? null, picked, effort), !list && !failed, labelOf('think'))} />
    </div>
  );
}

function ProviderRows({ g }: { g: GuideSettings }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, models } = useSettings();
  const svc = models?.provider ?? 'chatgpt';
  const catalogId = models?.backends.pi_catalog?.pi_provider ?? '';
  const picked = svc === 'pi_catalog' ? PI + catalogId : svc;
  const services = [...GUIDE_SVC, ...g.providers.map((p) => ({ value: PI + p.id, label: p.user_key ? t('model.piUserKey', { name: p.name }) : p.name }))];
  if (!services.some((o) => o.value === picked)) services.push({ value: picked, label: catalogId });
  const pickService = (v: string) => {
    if (v === picked) return;
    const to: Record<string, string> = v.startsWith(PI) ? { svc: 'pi_catalog', piProvider: v.slice(PI.length) } : { svc: v };
    // agentd takes no key only for the compatible API.
    if (svc === 'compatible' && model.value('acct') === 'local_no_auth') to.acct = 'api_key';
    void model.save(to, labelOf('svc')).then((saved) => saved && g.touched());
  };
  return (
    <>
      <SetRow
        id="svc"
        title={labelOf('svc')}
        desc={g.piFileError ?? undefined}
        descTone="attention"
        control={<Select label={labelOf('svc')} value={picked} options={services} disabled={ro} onChange={pickService} />}
      />
      <AccountRows key={picked} g={g} svc={svc} />
    </>
  );
}

/** A draft belongs to one provider, including each individual provider in Pi's catalog. */
function AccountRows({ g, svc }: { g: GuideSettings; svc: ModelProvider }) {
  const { t } = useTranslation(['onboarding', 'common', 'settingsGroups']);
  const { model, ro, models, reload } = useSettings();
  const c = useControls();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [keys, setKeys] = useState(0);
  const { touched } = g;
  // A save that finishes after a provider switch must not test the new provider.
  useEffect(() => { if (keys) touched(); }, [keys, touched]);
  const cfg = models?.backends[svc];
  const saveKey = () => {
    setSaving(true);
    void saveModels({ provider: svc, ...(svc === 'pi_catalog' ? { pi_provider: cfg?.pi_provider } : {}), api_key: cleanSecret(key) })
      .then(
        () => {
          setKey('');
          setReplacing(false);
          setKeys((n) => n + 1);
          reload('models');
          settled(['guideKey']);
          model.notify({ message: t('chat.keySaved'), severity: 'success' });
        },
        (e: unknown) => model.notify({ message: t('chat.keyFailed', { reason: failure(e).text }), severity: 'danger', about: ['guideKey'] }),
      )
      .finally(() => setSaving(false));
  };
  return (
    <>
      {(svc === 'anthropic' || svc === 'openai') && <SetRow id="apiBase" title={labelOf('apiBase')} control={c.text('apiBase', labelOf('apiBase'), 'https://…', ro, (v) => cleanApiUrl(v, svc))} />}
      {svc === 'chatgpt' ? (
        <ChatgptRow list={false} />
      ) : svc === 'compatible' ? (
        <OwnModelRows onAddress={g.serviceSaved} onKey={() => setKeys((n) => n + 1)} />
      ) : (
        <SetRow
          id="apikey"
          title={labelOf('apikey')}
          desc={cfg?.user_key ? t('settingsGroups:apiKey.fromPi') : cfg?.has_key ? t('chat.keyStored') : t('chat.keyNotSaved')}
          descTone={cfg?.has_key ? undefined : 'attention'}
          control={<>
            {cfg?.has_key && !cfg.user_key && !replacing ? (
              <>
                <Masked>{t('common:status.saved')}</Masked>
                <Btn disabled={ro} onClick={() => setReplacing(true)}>
                  {t('chat.replace')}
                </Btn>
              </>
            ) : (
              <>
                <Field
                  type="password"
                  label="API Key"
                  placeholder={cfg?.has_key ? t('chat.newKey') : t('chat.pasteKey')}
                  value={key}
                  disabled={ro || saving}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onPaste={(e) => pasteCleaned(e, key, cleanSecret, setKey)}
                  onChange={setKey}
                />
                <Btn loading={saving} disabled={ro || !cleanSecret(key) || saving} onClick={saveKey}>
                  {t('common:actions.save')}
                </Btn>
              </>
            )}
          </>}
        />
      )}
      <ModelRows connected={g.connected} missing={g.blocker === 'missing_model'} keys={keys} failed={g.modelsFailed} onFailed={g.listFailed} />
    </>
  );
}

/** 对话: 和她对话, then the kernel, its account and model, read-only while agentd is down or restarting; the last row is the test, which
 *  runs by itself after a change, or says why there is none, and gives its place to the notice while the rows are read-only. */
export function StepChat({ g }: { g: GuideSettings }) {
  const { t } = useTranslation('onboarding');
  const { ctx, backendStatus, accountError, connected, kernelError, test, runTest } = g;
  const pi = g.kernel === 'pi';
  const readable = backendReachable(backendStatus);
  const lamp = backendIndicator(backendStatus);
  const unread = pi && accountError;
  const roReason = !readable ? lamp.text : unread ? t('chat.accountUnread') : pi && ctx.models === null ? t('chat.accountReading') : undefined;
  const ro = roReason !== undefined;
  const waiting = backendStatus === 'checking' || backendStatus === 'restarting';
  const notice = readable && unread ? t('chat.accountUnread') : backendStatus === 'ready' ? null : lamp.text;
  const testTone: VisualStateKey = test.state === 'ok' ? 'ok' : test.state === 'testing' ? 'waiting' : 'idle';
  const testText = test.state === 'testing' ? t('chat.testing') : test.state === 'ok' ? test.text : connected ? t('chat.untested') : t('chat.notConnected');
  return (
    <Frame n={2}>
      <Band plugin="light_ai" open={g.talks} fold={t('chat.fold')}>
        <SettingsCtx.Provider value={{ ...ctx, ro, roReason }}>
          <KernelRow g={g} />
          {pi ? <ProviderRows g={g} /> : <LocalRows g={g} />}
          {!ro && <SetRow
            id="mtest"
            title={labelOf('mtest')}
            desc={test.state === 'ok' ? t('chat.testOk') : test.state === 'bad' ? test.text : (kernelError ?? (connected ? t('chat.testHint') : t('chat.connectToTest')))}
            descTone={test.state === 'ok' ? 'ok' : test.state === 'bad' ? 'bad' : undefined}
            control={
              <>
                {test.state !== 'bad' && <StatusLamp size="sm" state={testTone} label={testText} />}
                <Btn loading={test.state === 'testing'} disabled={!connected} disabledReason={t('chat.connectFirst')} onClick={runTest}>
                  {t('chat.test')}
                </Btn>
              </>
            }
          />}
        </SettingsCtx.Provider>
      </Band>
      {notice && (
        <ErrBar
          message={!readable || unread ? t('chat.readOnly', { notice }) : notice}
          tone={backendStatus === 'offline' ? 'danger' : 'warning'}
          extra={waiting ? undefined : <Btn onClick={g.retryAgentd}>{t('chat.reconnect')}</Btn>}
        />
      )}
    </Frame>
  );
}

function Mouse({ side }: { side: 'left' | 'right' }) {
  return (
    <svg className={styles.mouse} viewBox="0 0 20 24" aria-hidden="true">
      <rect x="2" y="1" width="16" height="22" rx="8" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M2 10h16M10 1v9" stroke="currentColor" strokeWidth="1.5" />
      <path d={side === 'left' ? 'M3 9V8a7 7 0 0 1 7-7v9z' : 'M17 9V8a7 7 0 0 0-7-7v9z'} className={styles.btnFill} />
    </svg>
  );
}

type Lamp = [VisualStateKey, string];

/** 完成: her on the desk, one line per step with a link back to what is not done, and the three ways to call her. */
export function StepDone({ o, g, v, missing, goto }: { o: Onboarding; g: GuideSettings; v: GuideVoice; missing: PermRow[]; goto: (n: OnboardingStep) => void }) {
  const { t } = useTranslation(['onboarding', 'common']);
  const { model } = g.ctx;
  const her = o.current;
  const ready = g.talks && (g.configured || g.test.state === 'ok');
  const visible = her && o.desk === 'here';
  const quick = o.hotkeys.hk_quick ?? String(model.value('hk_quick') ?? '');
  const { voice, voiceSource: source } = g.ctx.diag;
  const [voiceTone, voiceLabel]: Lamp =
    v.base && v.base.state !== 'ready' ? baseText(v.base, model.value('voiceProvider') === 'breeze_cpp')
      : v.test.state === 'bad' ? ['broken', v.test.text]
      : voice ? voiceLamp(voice) : ['idle', t('done.textOnly')];
  const voicePlugin = usePlugins().voice;
  const backend = backendIndicator(g.backendStatus);
  const pi = g.kernel === 'pi';
  // `missing` also holds the permissions not read yet.
  const lacking = missing.filter((p) => p.state === 'denied' || p.state === 'notDetermined');
  // A service that is down, or an account that cannot be read, outranks an earlier test or the account last read.
  const chat: Lamp =
    !g.talks ? ['stopped', t('done.chatOff')]
      : !backendReachable(g.backendStatus) ? [backend.tone, backend.text]
      : pi && g.accountError ? ['broken', t('chat.accountUnread')]
      : g.test.state === 'ok' ? ['ok', t('done.connected', { service: g.service ?? '' })]
      : ready ? ['ok', t('done.configured', { service: g.service ?? '' })]
      : pi && g.ctx.models === null ? ['waiting', t('chat.accountReading')]
      : g.blocker === 'test_failed' ? ['broken', blockerText('test_failed')]
      : g.blocker === 'missing_model' ? (g.modelsFailed ? ['broken', t('chat.modelsFailed', { reason: g.modelsFailed })] : ['waiting', blockerText('missing_model')])
      : !pi && g.kernelError ? [runtimeKind(g.ctx.runtime?.wire.error ?? null) === 'wait' ? 'waiting' : 'broken', g.kernelError]
      : ['waiting', t('done.noAccount')];
  const muted = model.value('mute') === true;
  const ptt = model.value('hk_ptt');
  const names = (perms: PermRow[]) => perms.map((p) => p.label).join(t('listSep'));
  const lines: Array<[string, Lamp, ReactNode]> = [
    [
      t('common:nav.operator'),
      !her ? ['idle', t('done.noOperator')] : [DESK[o.desk], `${her.name} │ ${t(`desk.${o.desk}`)}`],
      !her && <Btn size="sm" loading={o.packagePicking} onClick={o.importPackage}>{t('common:actions.import')}</Btn>,
    ],
    [t('steps.chat.label'), chat, g.talks && chat[0] !== 'ok' && <Btn size="sm" onClick={() => goto(2)}>{t('done.setUp')}</Btn>],
    [
      labelOf('mute'),
      her && !her.voice ? ['idle', t('done.noVoice')]
        : !g.talks || muted ? ['idle', t('done.textOnly')]
        : !voicePlugin ? ['stopped', t('done.voiceOff')]
        : voiceTone === 'ok' ? ['ok', t('done.voiceReady', { name: voiceSource(source?.provider ?? 'none') ?? labelOf('tts') })]
        : [voiceTone, voiceLabel],
      g.talks && voicePlugin && her?.voice !== false && !muted && (voiceTone === 'broken' || v.base?.state === 'absent') && <Btn size="sm" onClick={() => goto(3)}>{t('done.goConfigure')}</Btn>,
    ],
    [
      t('done.ptt'),
      !g.talks ? ['stopped', t('done.chatDisabled')]
        : !voicePlugin ? ['stopped', t('done.voiceOff')]
        : lacking.length ? ['waiting', t('done.missingPerms', { list: names(lacking) })]
        : missing.length ? ['idle', t('done.permsUnread', { list: names(missing) })]
        : !ptt ? ['idle', t('common:status.notSetUp')]
        : v.noMic ? ['waiting', t('done.noMic')]
        : ['ok', t('done.ready')],
      g.talks && voicePlugin && (missing.length > 0 || !ptt) && <Btn size="sm" onClick={() => goto(3)}>{missing.length ? t('done.grant') : t('done.goConfigure')}</Btn>,
    ],
  ];
  return (
    <>
      <GuideCard
        title={visible ? t('done.title', { name: her.name }) : t('done.noCharTitle')}
        lead={!her ? t('done.noCharLead') : !visible ? t('done.noDeskLead') : t(chat[0] === 'ok' ? 'done.talks' : 'done.desktopOnly', { name: her.name })}
      />
      {her && (
        <div className={styles.desk} data-g="frame" data-under="" aria-hidden="true">
          <span className={styles.fig}>
            <CharacterArt src={her.portrait ?? her.head} kind={her.portrait ? 'portrait' : 'head'} w={220} h={300} />
          </span>
          <span className={styles.line} />
        </div>
      )}
      <div className={styles.side}>
        <Slab id="result" variant="plate" title={t('done.results')}>
          <div className={styles.kv}>
            {lines.map(([k, [state, label], l]) => (
              <div key={k} className={styles.kvRow}>
                <span className={styles.k}>{k}</span>
                <span><StatusLamp size="sm" wrap state={state} label={label} /></span>
                <span>{l}</span>
              </div>
            ))}
          </div>
        </Slab>
        <Slab id="calls" variant="plate" title={her ? t('done.calls', { name: her.name }) : t('done.callsAny')}>
          <div className={styles.calls}>
            {visible && (
              <>
                <div className={styles.call}>
                  <span className={styles.how}><Mouse side="left" />{t('done.leftClick')}</span>
                  <b>{t('done.touch')}</b>
                </div>
                <div className={styles.call}>
                  <span className={styles.how}><Mouse side="right" />{t('done.rightClick')}</span>
                  <b>{t('done.wheel')}</b>
                </div>
              </>
            )}
            <div className={styles.call}>
              <KeyCell keys={quick ? capsOf(hotkeyText(quick)) : undefined} />
              <b>{g.talks ? t('done.openChat') : t('done.quickInput')}</b>
            </div>
          </div>
        </Slab>
      </div>
      {o.packageDialog}
    </>
  );
}

