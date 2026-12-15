import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type OnboardingStep } from '../../bridge';
import { tKey, UI_LANGUAGES } from '../../i18n';
import { hotkeyText } from '../../bridge/platformText';
import { gameClips } from '../../design/gameClips.generated';
import type { VisualStateKey } from '../../domain/states';
import { voiceLamp, voiceSource } from '../../domain/voiceState';
import { ImportRun } from '../../features/character/ImportRun';
import { useImportState } from '../../features/character/useImportState';
import { usePlugins } from '../../shell/plugins';
import { Btn, CharacterArt, Empty, ErrBar, Field, Select, useGameClip } from '../../ui';
import { isStill } from '../../ui/still';
import { GameFrame, MicroLabel, StatusLamp } from '../../ui/game';
import { failure, readCatalog, saveModels } from '../settings/api';
import { Band } from '../settings/Band';
import { useControls } from '../settings/controls';
import { SettingsCtx, useSettings } from '../settings/ctx';
import { COMPATIBLE_THINKING, effortOptions, listsOwnModels, modelOptions, SVC, thinkOptions } from '../settings/fields';
import { capsOf } from '../settings/groups/Keys';
import { KernelLoginRow } from '../settings/groups/KernelLogin';
import { useKernelModels } from '../settings/groups/KernelRoutes';
import { ChatgptRow } from '../settings/groups/ModelChatgpt';
import { KeyCell, Masked } from '../settings/kit';
import type { PermRow } from '../settings/perms';
import { labelOf } from '../settings/registry';
import { SetRow } from '../settings/SetRow';
import { SetSection } from '../settings/SetSection';
import { Slab } from '../settings/Slab';
import type { WireCatalog } from '../settings/wire';
import { backendIndicator, doneCopy } from './copy';
import { Choices } from './Choices';
import { KernelRow } from './KernelRow';
import { blockerText, type GuideSettings } from './useGuideSettings';
import { backendReachable } from './useGuideBackend';
import type { GuideVoice } from './useGuideVoice';
import { baseText } from './StepVoice';
import type { Desk, Onboarding } from './useOnboarding';
import card from './GuideCard.module.css';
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

/** A hue per character for the drawn head when her package has none. */
const hueOf = (id: string) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 17);

/** Drawn figure: a gradient, halftone dots and a standing silhouette, head kept in view; no game image. */
function DrawnHead({ id }: { id: string }) {
  const h = hueOf(id);
  return (
    <svg className={styles.drawn} viewBox="0 0 120 360" preserveAspectRatio="xMidYMin slice" aria-hidden="true">
      <defs>
        <linearGradient id={`g-${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={`hsl(${h} 30% 34%)`} />
          <stop offset="1" stopColor={`hsl(${h} 25% 14%)`} />
        </linearGradient>
        <pattern id={`ht-${id}`} width="4" height="4" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r=".7" fill="#fff" fillOpacity=".12" />
        </pattern>
      </defs>
      <rect width="120" height="360" fill={`url(#g-${id})`} />
      <rect width="120" height="360" fill={`url(#ht-${id})`} />
      <path d="M40 92c-7-30 8-50 20-50s28 16 22 50c4 18 1 40-5 52H44c-6-12-8-34-4-52z" fill={`hsl(${h} 35% 70%)`} fillOpacity=".55" />
      <path d="M33 126c6-8 16-12 27-12s21 4 27 12l7 92-11 30 6 112H31l6-112-11-30zM44 248h14l-3 112H41zM62 248h14l3 112H65z" fill={`hsl(${h} 18% 80%)`} fillOpacity=".7" />
      <ellipse cx="60" cy="86" rx="17" ry="20" fill={`hsl(${h} 20% 86%)`} fillOpacity=".85" />
      <path d="M42 76c6-15 28-17 36-2-9-4-24-6-36 2z" fill={`hsl(${h} 35% 60%)`} />
    </svg>
  );
}

/** 欢迎: the display language, taken at once by every window. */
export function StepWelcome() {
  const { model, native } = useSettings();
  const value = String(model.value('uiLang') ?? 'system');
  return (
    <Frame n={1}>
      <SetSection title={labelOf('uiLang')}>
        <Choices
          large
          label={labelOf('uiLang')}
          value={value}
          disabled={!native}
          options={['system', ...UI_LANGUAGES].map((v) => ({ value: v, label: tKey(`settingsItems:options.ui_language.${v}`) }))}
          onChange={(v) => model.set('uiLang', v)}
        />
      </SetSection>
    </Frame>
  );
}

const DESK: Record<Desk, VisualStateKey> = { unread: 'idle', appearing: 'waiting', here: 'ok', hidden: 'stopped' };

const QUALITIES = ['ultra', 'high', 'medium', 'low', 'light'] as const;

/** 角色: the roster as standing figures the content area's height (a cell switches her), 导入 as the last cell, the drawing quality under it; whether she is on the desktop sits under the step card. */
export function StepChar({ o }: { o: Onboarding }) {
  const { t } = useTranslation(['onboarding', 'common']);
  const controls = useControls();
  const quality = String(useSettings().model.value('rnd.quality') ?? '');
  const list = o.characters ?? [];
  const c = o.current;
  const importing = useImportState();
  const importingPackage = importing.running && importing.kind === 'package';
  // charListIn on the roster and charRowIn on its cells, as the game's character list comes in.
  const roll = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.charListIn, roll, { autoplay: !isStill() });
  useGameClip(gameClips.charRowIn, roll, { autoplay: !isStill() });
  return (
    <>
      <div ref={roll} className={styles.roll}>
        <SetSection title={t('char.roster')}>
          {o.rosterError && <ErrBar message={o.rosterError} onRetry={o.readCharacters} />}
          {list.length === 0 ? (
            !o.rosterError && <Empty size="compact" title={t('char.none')} action={<Btn disabled={importing.running} onClick={o.importPackage}>{t('char.importPack')}</Btn>} />
          ) : (
            <div className={styles.roster} role="radiogroup" aria-label={t('char.rosterLabel')} data-g="root">
              {list.map((r) => (
                <button key={r.id} type="button" role="radio" aria-checked={r.active} className={styles.rc} data-g="row" title={r.name} onClick={() => !r.active && o.pick(r.id)}>
                  <span className={styles.art}>
                    <CharacterArt src={r.portrait ?? r.head} kind={r.portrait ? 'portrait' : 'head'} w={240} h={640} fallback={<DrawnHead id={r.id} />} />
                    {r.active && (
                      <span className={styles.chk} aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </span>
                  <span className={styles.foot}>
                    <span className={styles.nm}>{r.name}</span>
                    <span className={styles.en} aria-hidden="true">
                      <MicroLabel>{r.en}</MicroLabel>
                    </span>
                  </span>
                </button>
              ))}
              <button type="button" className={styles.rc} data-add="" data-g="row" disabled={importing.running} onClick={o.importPackage}>
                <span className={styles.art}>
                  <span className={styles.plus} aria-hidden="true">
                    +
                  </span>
                  <span className={styles.addTx}>{t('char.importPack')}</span>
                </span>
                <span className={styles.foot}>
                  <span className={styles.nm}>{t('common:actions.import')}</span>
                </span>
              </button>
            </div>
          )}
        </SetSection>
        {importingPackage && <ImportRun state={importing} />}
        <SetRow
          id="rnd.quality"
          title={labelOf('rnd.quality')}
          desc={t('char.qualityDesc')}
          control={controls.select('rnd.quality', [...QUALITIES, ...(quality === 'custom' ? ['custom'] : [])].map((v) => ({ value: v, label: tKey(`settingsItems:options.render_quality.${v}`) })))}
        />
        {o.packageDialog}
      </div>
      {c && (
        <div className={styles.picked} data-picked="">
          <SetRow
            id="onDesk"
            title={t('char.selected', { name: c.name })}
            desc={c.voice ? t('char.hasVoice') : t('char.noVoice')}
            control={<StatusLamp size="sm" state={DESK[o.desk]} label={t(`desk.${o.desk}`)} />}
          />
        </div>
      )}
    </>
  );
}

/** One 模型服务 list without Pi's catalog: the guide connects one account; the rest stays on the settings page. */
const GUIDE_SVC = SVC.filter((o) => o.value !== 'pi_catalog');

/** The saved service's 模型 and 思考强度: its own /models once the account is there (ChatGPT, 兼容 API), else Pi's offline catalog; a model ID without a list.
 *  `missing` says on the row that no model holds 下一步. */
function ModelRows({ connected, missing }: { connected: boolean; missing: boolean }) {
  const { t } = useTranslation(['onboarding', 'ui']);
  const { model, models } = useSettings();
  const { notify } = model;
  const c = useControls();
  const saved = models?.provider;
  const [catalog, setCatalog] = useState<{ svc: string; list: WireCatalog } | null>(null);
  const readable = saved !== undefined && (connected || !listsOwnModels(saved));
  useEffect(() => {
    if (!readable) return;
    let live = true;
    readCatalog().then(
      (list) => live && setCatalog({ svc: saved, list }),
      (e: unknown) => live && notify({ message: t('ui:pageIssues.readFailed', { what: labelOf('chatModel'), reason: failure(e).text }), severity: 'danger' }),
    );
    return () => {
      live = false;
    };
  }, [readable, saved, notify, t]);
  const listed = catalog && catalog.svc === saved ? catalog.list.models : [];
  const picked = listed.find((m) => m.id === String(model.value('chatModel') ?? ''));
  const levels = saved === 'compatible' ? (model.value('reasoning') === true ? COMPATIBLE_THINKING : null) : picked?.reasoning ? picked.thinking_levels : null;
  return (
    <div className={styles.pair}>
    <SetRow
      id="chatModel"
      title={labelOf('chatModel')}
      desc={missing ? blockerText('missing_model') : undefined}
      descTone={missing ? 'attention' : undefined}
      control={listed.length ? c.select('chatModel', listed.map((m) => ({ value: m.id, label: m.name || m.id })), [], false, labelOf('chatModel')) : c.text('chatModel', labelOf('chatModel'), t('chat.modelId'))}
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
  if (g.signsIn) return <KernelLoginRow backend={kernel === 'acp:deepseek-harness' ? 'deepseek' : kernel} before={g.useAppLogin} />;
  if (!g.connected) return null;
  const picked = String(model.value('mainModel') ?? '');
  return (
    <div className={styles.pair}>
      <SetRow
        id="mainModel"
        title={labelOf('chatModel')}
        desc={failed && t('chat.modelsFailed', { reason: failed })}
        descTone={failed ? 'attention' : undefined}
        control={failed ? c.text('mainModel', labelOf('chatModel'), t('chat.modelId')) : c.select('mainModel', modelOptions(list ?? [], picked), [], !list, labelOf('chatModel'))}
      />
      <SetRow id="mainEffort" title={labelOf('think')} control={c.select('mainEffort', effortOptions(list ?? null, picked, String(model.value('mainEffort') ?? '')), [], !list && !failed, labelOf('think'))} />
    </div>
  );
}

/** The service's account row: ChatGPT sign-in, or an API key kept by agentd and never read back. */
function AccountRows({ connected, missingModel, onKey }: { connected: boolean; missingModel: boolean; onKey: () => void }) {
  const { t } = useTranslation(['onboarding', 'common']);
  const { model, ro, models, reload } = useSettings();
  const c = useControls();
  const svc = String(model.value('svc') ?? models?.provider ?? 'chatgpt');
  // A typed key belongs to the service it was typed for: picking another one starts empty.
  const [typed, setTyped] = useState({ svc, key: '', replacing: false });
  const mine = typed.svc === svc ? typed : { svc, key: '', replacing: false };
  const { key, replacing } = mine;
  const setKey = (k: string) => setTyped({ ...mine, key: k });
  const setReplacing = (r: boolean) => setTyped({ ...mine, replacing: r });
  const cfg = models?.backends[svc as keyof NonNullable<typeof models>['backends']];
  const saveKey = () => {
    if (key.trim().length < 8) return model.notify({ message: t('chat.keyTooShort'), severity: 'warning' });
    void saveModels({ provider: svc, api_key: key.trim() }).then(
      () => {
        setTyped((t) => (t.svc === svc ? { svc, key: '', replacing: false } : t));
        reload('models');
        onKey();
        model.notify({ message: t('chat.keySaved'), severity: 'success' });
      },
      (e: unknown) => model.notify({ message: t('chat.keyFailed', { reason: failure(e).text }), severity: 'danger', persistent: true }),
    );
  };
  return (
    <>
      <SetRow
        id="svc"
        title={labelOf('svc')}
        control={<Select label={labelOf('svc')} value={svc} options={GUIDE_SVC} disabled={ro} onChange={(v) => model.set('svc', v)} />}
      />
      {(svc === 'anthropic' || svc === 'openai') && <SetRow id="apiBase" title={labelOf('apiBase')} control={c.text('apiBase', labelOf('apiBase'), 'https://…', ro)} />}
      {svc === 'chatgpt' ? (
        <ChatgptRow list={false} />
      ) : (
        <SetRow
          id="apikey"
          title={labelOf('apikey')}
          desc={cfg?.has_key ? (getBridge().platform === 'windows' ? t('chat.keyStoredWin') : t('chat.keyStoredMac')) : t('chat.keyNotSaved')}
          descTone={cfg?.has_key ? undefined : 'attention'}
          control={
            cfg?.has_key && !replacing ? (
              <>
                <Masked>{t('common:status.saved')}</Masked>
                <Btn disabled={ro} onClick={() => setReplacing(true)}>
                  {t('chat.replace')}
                </Btn>
              </>
            ) : (
              <>
                <Field type="password" label="API Key" placeholder={cfg?.has_key ? t('chat.newKey') : t('chat.pasteKey')} value={key} disabled={ro} onChange={setKey} />
                <Btn disabled={ro || !key} onClick={saveKey}>
                  {t('common:actions.save')}
                </Btn>
              </>
            )
          }
        />
      )}
      <ModelRows connected={connected} missing={missingModel} />
    </>
  );
}

/** 对话: 和她对话, then the kernel, its account and model, read-only while agentd is down or restarting; the last row is the test, which
 *  runs by itself after a change, or says why there is none, and gives its place to the notice while the rows are read-only. */
export function StepChat({ g }: { g: GuideSettings }) {
  const { t } = useTranslation('onboarding');
  const { ctx, backendStatus, accountError, connected, kernelError, test, runTest } = g;
  const bridge = usePlugins().harness_bridge;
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
    <Frame n={3}>
      <Band plugin="light_ai" open={g.talks} fold={t('chat.fold')} restartable={false}>
        <SettingsCtx.Provider value={{ ...ctx, ro, roReason }}>
          <KernelRow g={g} />
          {pi ? <AccountRows connected={connected} missingModel={g.blocker === 'missing_model'} onKey={g.touched} /> : bridge && <LocalRows g={g} />}
          {!ro && <SetRow
            id="mtest"
            title={labelOf('mtest')}
            desc={test.state === 'ok' ? t('chat.testOk') : test.state === 'bad' ? test.text : (kernelError ?? (connected ? t('chat.testHint') : t('chat.connectToTest')))}
            descTone={test.state === 'ok' ? 'ok' : test.state === 'bad' ? 'bad' : undefined}
            control={
              <>
                {test.state !== 'bad' && <StatusLamp size="sm" state={testTone} label={testText} />}
                <Btn loading={test.state === 'testing'} disabled={ro || !connected} disabledReason={roReason ?? t('chat.connectFirst')} onClick={runTest}>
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

/** 完成: her on the desk, one line per step with a link back to what is not done, and the three ways to call her. */
export function StepDone({ o, g, v, missing, goto }: { o: Onboarding; g: GuideSettings; v: GuideVoice; missing: PermRow[]; goto: (n: OnboardingStep) => void }) {
  const { t } = useTranslation(['onboarding', 'common']);
  const { model } = g.ctx;
  const her = o.current;
  const ready = g.talks && (g.configured || g.test.state === 'ok');
  const copy = doneCopy(her?.name ?? null, ready);
  const quick = o.hotkeys.hk_quick ?? String(model.value('hk_quick') ?? '');
  const { voice, voiceSource: source } = g.ctx.diag;
  const [voiceTone, voiceLabel]: [VisualStateKey, string] = v.base && v.base.state !== 'ready' ? baseText(v.base) : voice ? voiceLamp(voice, null) : ['idle', t('done.textOnly')];
  const voicePlugin = usePlugins().voice;
  // An unfinished 对话 names what to fix there: the background service, the account read, the account, the model or the test.
  const backend = backendIndicator(g.backendStatus);
  const pi = g.kernel === 'pi';
  const [chatTone, chatLabel]: [VisualStateKey, string] =
    !backendReachable(g.backendStatus) ? [backend.tone, backend.text]
      : pi && g.accountError ? ['broken', t('chat.accountUnread')]
      : pi && g.ctx.models === null ? ['waiting', t('chat.accountReading')]
      : g.blocker === 'test_failed' ? ['broken', blockerText('test_failed')]
      : g.blocker === 'missing_model' ? ['waiting', blockerText('missing_model')]
      : ['waiting', t('done.noAccount')];
  const lines: Array<[string, ReactNode, ReactNode]> = [
    [t('common:nav.operator'), her ? <StatusLamp size="sm" state={DESK[o.desk]} label={o.desk === 'here' ? t('done.running', { name: her.name }) : `${her.name} │ ${t(`desk.${o.desk}`)}`} /> : <StatusLamp size="sm" state="idle" label={t('done.noOperator')} />, !her && <Btn size="sm" onClick={() => goto(2)}>{t('common:actions.import')}</Btn>],
    [
      t('common:nav.chat'),
      !g.talks ? <StatusLamp size="sm" state="stopped" label={t('done.chatOff')} /> : g.test.state === 'ok' ? <StatusLamp size="sm" state="ok" label={t('done.connected', { service: g.service ?? '' })} /> : ready ? <StatusLamp size="sm" state="ok" label={t('done.configured', { service: g.service ?? '' })} /> : <StatusLamp size="sm" state={chatTone} label={chatLabel} />,
      g.talks && !ready && <Btn size="sm" onClick={() => goto(3)}>{t('done.setUp')}</Btn>,
    ],
    [
      labelOf('mute'),
      her && !her.voice ? <StatusLamp size="sm" state="idle" label={t('done.noVoice')} />
        : !g.talks || model.value('mute') === true ? <StatusLamp size="sm" state="idle" label={t('done.textOnly')} />
        : !voicePlugin ? <StatusLamp size="sm" state="stopped" label={t('done.voiceOff')} />
        : <StatusLamp size="sm" state={voiceTone} label={voiceTone === 'ok' ? t('done.voiceReady', { name: voiceSource(source?.provider ?? 'none') ?? labelOf('tts') }) : voiceLabel} />,
      g.talks && voicePlugin && her?.voice !== false && model.value('mute') !== true && (voiceTone === 'broken' || v.base?.state === 'absent') && <Btn size="sm" onClick={() => goto(4)}>{t('done.goConfigure')}</Btn>,
    ],
    [
      t('done.ptt'),
      !g.talks ? <StatusLamp size="sm" state="stopped" label={t('done.chatDisabled')} />
        : !voicePlugin ? <StatusLamp size="sm" state="stopped" label={t('done.voiceOff')} />
        : missing.length ? <StatusLamp size="sm" state="waiting" label={t('done.missingPerms', { list: missing.map((p) => p.label).join(t('listSep')) })} /> : <StatusLamp size="sm" state="ok" label={t('done.ready')} />,
      g.talks && voicePlugin && missing.length > 0 && <Btn size="sm" onClick={() => goto(4)}>{t('done.grant')}</Btn>,
    ],
  ];
  return (
    <div className={styles.done}>
      <div className={styles.desk} data-g="frame" aria-hidden="true">
        <span className={styles.wm}>{her?.name}</span>
        {her && (
          <span className={styles.fig}>
            <CharacterArt src={her.head} kind="head" w={220} h={300} fallback={<DrawnHead id={her.id} />} />
          </span>
        )}
        <span className={styles.line} />
      </div>
      <div className={styles.side} data-g="text">
        <h1 className={card.h1} data-g="title">
          {copy.title}
        </h1>
        <span className={card.rule} data-g="rule" aria-hidden="true">
          <i />
          <b />
        </span>
        <p className={styles.lead}>{copy.lead}</p>
        <Slab id="result" variant="plate" title={t('done.results')}>
          <div className={styles.kv}>
            {lines.map(([k, v, l]) => (
              <div key={k} className={styles.kvRow}>
                <span className={styles.k}>{k}</span>
                <span>{v}</span>
                <span>{l}</span>
              </div>
            ))}
          </div>
        </Slab>
        <Slab id="calls" variant="plate" title={her ? t('done.calls', { name: her.name }) : t('done.callsAny')}>
          <div className={styles.calls}>
            <div className={styles.call}>
              <span className={styles.how}>
                <Mouse side="left" />
                {t('done.leftClick')}
              </span>
              <b>{t('done.touch')}</b>
            </div>
            <div className={styles.call}>
              <span className={styles.how}>
                <Mouse side="right" />
                {t('done.rightClick')}
              </span>
              <b>{t('done.wheel')}</b>
            </div>
            <div className={styles.call}>
              <KeyCell keys={quick ? capsOf(hotkeyText(quick)) : undefined} none={quick === ''} />
              <b>{g.talks ? t('done.openChat') : t('done.quickInput')}</b>
            </div>
          </div>
        </Slab>
      </div>
    </div>
  );
}

