import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type OnboardingDestination, type OnboardingStep } from '../../bridge';
import { bridgeFailure, codeText } from '../../domain/errorText';
import { voiceLamp, voiceSource } from '../../domain/voiceState';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, ErrBar, InfoTip, Tabs } from '../../ui';
import { FootBar, LoadBar, PageMark, StatusLamp } from '../../ui/game';
import { SettingsCtx } from '../settings/ctx';
import { labelOf } from '../settings/registry';
import { SettingsOverlays } from '../settings/SettingsOverlays';
import page from '../settings/Page.module.css';
import { backendIndicator, STEPS, STEP_IDS } from './copy';
import { GuideCard } from './GuideCard';
import { MediaIn, Primary, useGuideMotion } from './guideMotion';
import { Frame, StepChar, StepChat, StepDone } from './Steps';
import { StepVoice } from './StepVoice';
import { GUIDE_PERMS, useGuideSettings, type GuideSettings } from './useGuideSettings';
import { useGuideVoice } from './useGuideVoice';
import { useOnboarding, type Onboarding } from './useOnboarding';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';
import styles from './Page.module.css';

/** 首次设置: the native guide window opens main.html#/onboarding; every row saves the same value the settings page does. */
export function OnboardingPage() {
  const o = useOnboarding();
  const { run } = o;
  const step = o.s?.step;
  // The guide's only rows a settings jump can reach are its permission rows on 声音; 'perms' is the settings page's list of them.
  const [seek, setSeek] = useState<PermissionKind | null>(null);
  const goRow = useCallback(
    (id: string) => {
      const kind = id === 'perms' ? GUIDE_PERMS[0] : GUIDE_PERMS.find((k) => k === id);
      if (!kind) return;
      if (step === 3) setSeek(kind);
      else void run('goto', (ops) => ops.goto(3)).then((r) => r && setSeek(kind));
    },
    [run, step],
  );
  useEffect(() => {
    if (!seek || step !== 3) return;
    // A folded 声音 or a platform without the permission has no row: the jump ends here either way.
    document.querySelector(`[data-row="${seek}"]`)?.scrollIntoView?.({ block: 'center' });
    setSeek(null);
  }, [seek, step]);
  const g = useGuideSettings(goRow);
  return (
    <SettingsCtx.Provider value={g.ctx}>
      <Guide o={o} g={g} />
      <SettingsOverlays />
    </SettingsCtx.Provider>
  );
}

function Guide({ o, g }: { o: Onboarding; g: GuideSettings }) {
  const { t } = useTranslation(['onboarding', 'common', 'settingsGroups']);
  const { s, run } = o;
  const step: OnboardingStep = s?.step ?? 1;
  const root = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLDivElement>(null);
  const out = useGuideMotion(root);
  const roster = o.characters?.length ?? 0;
  // A permission still being read, or unreadable, is not granted either.
  const missing = g.ctx.perms.filter((p) => GUIDE_PERMS.includes(p.kind) && p.state !== 'granted' && p.state !== 'unsupported');
  // Her voice and 按住说话 work only with 对话 and the voice plug-in on.
  const plugins = usePlugins();
  const voiceOn = g.talks && plugins.voice;
  const v = useGuideVoice(g, voiceOn, o.current?.voice === true, o.current?.id ?? null);
  const chatReady = !g.talks || g.configured || g.test.state === 'ok';
  const canNext = step === 1 ? roster > 0 : step === 2 ? chatReady : step === 3;
  const live = !!s && !s.done;

  // The panel opens once the state is read; later page turns replay its entrance faster.
  const at = s ? step : 0;
  const [shown, setShown] = useState({ at, turned: false });
  if (shown.at !== at) setShown({ at, turned: shown.at !== 0 });

  /** The guide closes itself in the shell; the browser preview goes on to 主页. */
  const leave = () =>
    void out.play().then(() => {
      if (window.agenticComplex) return;
      toast(t('page.finished'));
      navigate({ page: 'home' });
    });
  const advance = (skip = false) => void run('advance', (ops) => ops.advance(skip ? { skip: true } : undefined));
  const back = () => void run('back', (ops) => ops.back());
  const goto = (n: OnboardingStep) => void run('goto', (ops) => ops.goto(n));
  const complete = (destination?: OnboardingDestination) =>
    void run('complete', (ops) => ops.complete(destination ? { destination } : undefined)).then((r) => r?.done && leave());
  const askSkip = () => {
    const { voice, voiceSource: source } = g.ctx.diag;
    const reads = voiceOn && o.current?.voice && g.ctx.model.value('mute') !== true && v.test.state !== 'bad' && voice != null && voiceLamp(voice, null)[0] === 'ok';
    const voiceName = reads ? voiceSource(source?.provider ?? 'none') : null;
    g.ctx.model.ask({
      title: t('skip.title'),
      list: [
        t('skip.keep', { name: o.current?.name ?? t('skip.noOperator'), chat: g.talks ? t('skip.chatOn') : t('skip.chatOff') }),
        t('skip.rest', {
          account: g.test.state === 'ok' ? t('skip.accountTested') : g.configured ? t('skip.accountSet') : t('skip.accountNone'),
          voice: voiceName ? t('skip.voiceReady', { name: voiceName }) : t('skip.textOnly'),
          ptt: missing.length === 0 && voiceOn ? t('skip.pttReady') : t('skip.pttOff'),
        }),
      ],
      note: t('skip.note'),
      cancelLabel: t('skip.continue'),
      confirmLabel: t('common:actions.skip'),
      onConfirm: async () => {
        const r = await run('skip', (ops) => ops.skip());
        if (r?.done) leave();
      },
    });
  };
  /** Settings › About's 重新运行首次设置, for this address opened in the main window, where the shell refuses the guide's ops. */
  const reopen = () =>
    g.ctx.model.ask({
      title: t('settingsGroups:about.onboarding.confirmTitle'),
      confirmLabel: t('settingsGroups:about.onboarding.start'),
      onConfirm: () =>
        getBridge().app.action('open_onboarding').then(
          () => navigate({ page: 'home' }),
          (e: unknown) =>
            bridgeFailure(e).code === 'not_implemented'
              ? g.ctx.model.notify({ message: t('settingsGroups:about.onboarding.unsupported'), severity: 'warning' })
              : g.ctx.model.notify({ message: t('settingsGroups:about.actionFailed', { action: labelOf('onb'), reason: codeText(bridgeFailure(e).code) ?? t('settingsGroups:shared.unknownReason') }), severity: 'danger', persistent: true }),
        ),
    });
  // A step cell or E onto the next step passes this one, as 下一步 does; any other cell only jumps.
  const onTab = (id: string) => {
    const n = Number(id) as OnboardingStep;
    if (!live || n === step) return;
    if (n === step + 1) advance(!canNext);
    else goto(n);
  };

  const C = STEPS[step];
  const stepLabel = (n: OnboardingStep) => t(`steps.${STEPS[n].id}.label`);
  let body;
  if (!s)
    body = (
      <section className={styles.step}>
        <GuideCard n={0} title={t('common:nav.firstTimeSetup')} />
        <Frame n={1}>{o.elsewhere ? (
          <div className={styles.loading} role="status">
            <span className={styles.tip}>{t('page.elsewhere', { action: labelOf('onb') })}</span>
            <div>
              <Btn go onClick={reopen}>{labelOf('onb')}</Btn>
            </div>
          </div>
        ) : o.loadError ? <ErrBar message={o.loadError} onRetry={o.reload} /> : (
          <div className={styles.loading} role="status" aria-busy="true">
            <span className={styles.tip}>{t('page.loading')}</span>
            <LoadBar fraction={0} indeterminate />
          </div>
        )}</Frame>
      </section>
    );
  else if (step === 4)
    body = (
      <section className={styles.step} data-step={step}>
        <StepDone o={o} g={g} v={v} missing={missing} goto={goto} />
      </section>
    );
  else
    body = (
      <section className={styles.step} data-step={step}>
        <GuideCard n={step} title={t(`steps.${C.id}.title`)} lead={C.id === 'done' ? undefined : t(`steps.${C.id}.lead`)} />
        {step === 1 ? <StepChar o={o} /> : step === 2 ? <StepChat g={g} /> : <StepVoice g={g} v={v} her={o.current} />}
      </section>
    );

  // 下一步 always goes on; a step it leaves unfinished is passed as skipped and listed on 完成.
  let right = null;
  if (live && step < 4)
    right = (
      <Primary>
        <Btn variant="primary" size="lg" loading={o.busy === 'advance'} onClick={() => advance(!canNext)}>
          {t('common:actions.next')}
        </Btn>
      </Primary>
    );
  // 完成 is the one way out: it closes the guide onto the main window.
  if (live && step === 4)
    right = (
      <Primary>
        <Btn variant="primary" size="lg" loading={o.busy === 'complete'} onClick={() => complete('home')}>
          {t('common:actions.finish')}
        </Btn>
      </Primary>
    );
  const error = o.opError ?? s?.completionError ?? null;
  const lamp = backendIndicator(g.backendStatus);

  return (
    <div ref={root} className={styles.root} data-theme="dark" data-page="onboarding" data-step={s ? step : undefined} role="region" aria-label={t('page.region', { step: t(`steps.${C.id}.label`) })}>
      <div className={page.page}>
        <EdgeDeco />
        <div className={styles.win}>
          <PageHeaderSlot
            // The back key goes back a step; on 角色 it leaves the guide for 主页, asking first as 跳过引导 does.
            {...(live ? { up: step > 1 ? { label: stepLabel((step - 1) as OnboardingStep), go: back } : { label: t('common:nav.home'), go: askSkip } } : {})}
            tabs={
              s && (
                <Tabs
                  variant="steps"
                  label={t('page.steps')}
                  value={String(step)}
                  onChange={onTab}
                  tabs={STEP_IDS.map((n) => ({ id: String(n), label: stepLabel(n), icon: STEPS[n].icon, ariaLabel: `${pad2(n)} ${stepLabel(n)}` }))}
                />
              )
            }
            // Only a background service that is not ready shows; a narrow bar keeps its lamp and moves the words to the hover.
            right={
              g.backendStatus !== 'ready' && (
                <span className={styles.lamp} title={lamp.text} role="status" aria-atomic="true">
                  <StatusLamp state={lamp.tone} label={lamp.text} onDark />
                </span>
              )
            }
          />
          <div className={styles.stage}>
            <PageMark />
            <div key={at} ref={media} className={styles.view}>
              <MediaIn root={media} turned={shown.turned} />
              {body}
            </div>
          </div>
          <div className={styles.foot}>
            <FootBar
              label={t('page.actions')}
              hint={
                <span className={styles.left}>
                  {step !== 4 && (
                    <Btn variant="text" size="sm" disabled={!live} onClick={askSkip}>
                      {t('page.skipGuide')}
                    </Btn>
                  )}
                  {error && (
                    <>
                      <span className={styles.hint} data-g="hint" data-tone="bad" role="alert">
                        {error}
                      </span>
                      {/* The line is cut short in a narrow bar; the ⓘ holds all of it. */}
                      <InfoTip>{error}</InfoTip>
                    </>
                  )}
                </span>
              }
              actions={
                <>
                  {s && <span className={styles.count}>{t('page.stepOf', { n: step, total: STEP_IDS.length })}</span>}
                  {right}
                </>
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}
