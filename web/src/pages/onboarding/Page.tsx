import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OnboardingStep } from '../../bridge';
import { voiceLamp, voiceSource } from '../../domain/voiceState';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, InfoTip, Tabs } from '../../ui';
import { FootBar, PageMark, StatusLamp } from '../../ui/game';
import { appAction } from '../settings/api';
import { SettingsCtx } from '../settings/ctx';
import { labelOf } from '../settings/registry';
import { SettingsOverlays } from '../settings/SettingsOverlays';
import page from '../settings/Page.module.css';
import { backendIndicator, STEPS, STEP_IDS } from './copy';
import { GuideCard } from './GuideCard';
import { MediaIn, Primary, useGuideMotion } from './guideMotion';
import { Frame, StepChar, StepChat, StepDone } from './Steps';
import { StepVoice } from './StepVoice';
import { useGuideSettings, type GuideSettings } from './useGuideSettings';
import { useGuideVoice } from './useGuideVoice';
import { useOnboarding, type Onboarding } from './useOnboarding';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';
import styles from './Page.module.css';

/** 首次设置: the native guide window opens main.html#/onboarding; every row saves the same value the settings page does. */
export function OnboardingPage() {
  const o = useOnboarding();
  const { step, goto } = o;
  // The guide's only rows a settings jump can reach are its permission rows on 声音; 'perms' is the settings page's list of them.
  const [seek, setSeek] = useState<PermissionKind | null>(null);
  const goRow = useCallback(
    (id: string) => {
      const kind = id === 'perms' ? 'microphone' : id;
      if (kind !== 'microphone' && kind !== 'inputMonitoring') return;
      if (step !== 3) goto(3);
      setSeek(kind);
    },
    [goto, step],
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
      <SettingsOverlays model={g.ctx.model} />
    </SettingsCtx.Provider>
  );
}

function Guide({ o, g }: { o: Onboarding; g: GuideSettings }) {
  const { t } = useTranslation(['onboarding', 'common', 'settingsGroups']);
  const { step, goto, elsewhere } = o;
  const root = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLDivElement>(null);
  const out = useGuideMotion(root);
  // A permission still being read, or unreadable, is not granted either.
  const missing = g.ctx.perms.filter((p) => p.state !== 'granted');
  // Her voice and 按住说话 work only with 对话 and the voice plug-in on.
  const plugins = usePlugins();
  const voiceOn = g.talks && plugins.voice;
  const v = useGuideVoice(g, voiceOn, o.current?.voice === true, o.current?.id ?? null);
  const live = !elsewhere && !o.done;

  // Later page turns replay the panel's entrance faster.
  const [shown, setShown] = useState({ step, turned: false });
  if (shown.step !== step) setShown({ step, turned: true });

  /** The guide closes itself in the shell; the browser preview goes on to 主页. */
  const leave = () =>
    void out.play().then(() => {
      if (window.agenticComplex) return;
      toast(t('page.finished'));
      navigate({ page: 'home' });
    });
  const finish = (completed: boolean) => o.finish(completed).then((ended) => ended && leave());
  const askSkip = () => {
    const { voice, voiceSource: source } = g.ctx.diag;
    const reads = voiceOn && o.current?.voice && g.ctx.model.value('mute') !== true && v.test.state !== 'bad' && voice != null && voiceLamp(voice)[0] === 'ok';
    const voiceName = reads ? voiceSource(source?.provider ?? 'none') : null;
    g.ctx.model.ask({
      title: t('skip.title'),
      list: [
        t('skip.keep', { name: o.current?.name ?? t('skip.noOperator'), chat: g.talks ? t('skip.chatOn') : t('skip.chatOff') }),
        t('skip.rest', {
          account: g.test.state === 'ok' ? t('skip.accountTested') : g.configured ? t('skip.accountSet') : t('skip.accountNone'),
          voice: voiceName ? t('skip.voiceReady', { name: voiceName }) : t('skip.textOnly'),
          ptt: v.noMic ? t('done.noMic') : missing.length === 0 && voiceOn && g.ctx.model.value('hk_ptt') ? t('skip.pttReady') : t('skip.pttOff'),
        }),
      ],
      note: t('skip.note'),
      cancelLabel: t('skip.continue'),
      confirmLabel: t('common:actions.skip'),
      onConfirm: async () => void (await finish(false)),
    });
  };
  /** Settings › About's 重新运行首次设置, for this address opened in the main window, where the shell refuses to end the guide. */
  const reopen = () =>
    g.ctx.model.ask({
      title: t('settingsGroups:about.onboarding.confirmTitle'),
      confirmLabel: t('settingsGroups:about.onboarding.start'),
      onConfirm: () =>
        appAction(g.ctx.model.notify, 'open_onboarding', t('settingsGroups:about.onboarding.unsupported'), (reason) => t('settingsGroups:about.actionFailed', { action: labelOf('onb'), reason })).then((ok) => {
          if (ok) navigate({ page: 'home' });
        }),
    });
  const C = STEPS[step];
  const stepLabel = (n: OnboardingStep) => t(`steps.${STEPS[n].id}.label`);
  const last = step === 4;
  let body;
  if (elsewhere)
    body = (
      <section className={styles.step}>
        <GuideCard n={0} title={t('common:nav.firstTimeSetup')} />
        <Frame n={1}>
          <div className={styles.loading} role="status">
            <span className={styles.tip}>{t('page.elsewhere', { action: labelOf('onb') })}</span>
            <div>
              <Btn go onClick={reopen}>{labelOf('onb')}</Btn>
            </div>
          </div>
        </Frame>
      </section>
    );
  else if (last)
    body = (
      <section className={styles.step} data-step={step}>
        <StepDone o={o} g={g} v={v} missing={missing} goto={goto} />
      </section>
    );
  else
    body = (
      <section className={styles.step} data-step={step}>
        <GuideCard
          n={step}
          title={t(`steps.${C.id}.title`)}
          lead={C.id === 'done' ? undefined : C.id === 'char' && o.desk === 'text' ? t('char.noModel') : t(`steps.${C.id}.lead`)}
          info={C.id === 'char' || C.id === 'chat' ? t(`steps.${C.id}.info`) : undefined}
          caution={C.id === 'chat' ? { text: t('steps.chat.caution'), info: t('steps.chat.cautionInfo') } : undefined}
        />
        {step === 1 ? <StepChar o={o} /> : step === 2 ? <StepChat g={g} /> : <StepVoice g={g} v={v} her={o.current} />}
      </section>
    );

  const error = o.finishError;
  const lamp = backendIndicator(g.backendStatus);

  return (
    <div ref={root} className={styles.root} data-theme="dark" data-page="onboarding" data-step={elsewhere ? undefined : step} role="region" aria-label={t('page.region', { step: stepLabel(step) })}>
      <div className={page.page}>
        <EdgeDeco />
        <div className={styles.win}>
          <PageHeaderSlot
            // The step cells go back a step, and 跳过首次设置 leaves: the guide's own window opens no 主页.
            {...(elsewhere ? {} : { up: 'none' as const })}
            tabs={
              !elsewhere && (
                <Tabs
                  variant="steps"
                  label={t('page.steps')}
                  value={String(step)}
                  onChange={(id) => live && goto(Number(id) as OnboardingStep)}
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
            <div key={step} ref={media} className={styles.view}>
              <MediaIn root={media} turned={shown.turned} />
              {body}
            </div>
          </div>
          <div className={styles.foot}>
            <FootBar
              label={t('page.actions')}
              hint={
                <span className={styles.left}>
                  {!last && (
                    <Btn variant="secondary" size="lg" tail={false} disabled={!live} onClick={askSkip}>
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
                  {!elsewhere && <span className={styles.count}>{t('page.stepOf', { n: step, total: STEP_IDS.length })}</span>}
                  {/* 下一步 always goes on: 完成 lists what a step leaves unfinished. */}
                  {live && (
                    <Primary>
                      <Btn variant="primary" size="lg" loading={o.busy} onClick={() => (last ? void finish(true) : goto((step + 1) as OnboardingStep))}>
                        {last ? t('common:actions.finish') : t('common:actions.next')}
                      </Btn>
                    </Primary>
                  )}
                </>
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}
