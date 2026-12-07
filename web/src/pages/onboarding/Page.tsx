import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { OnboardingDestination, OnboardingStep, PermissionKind } from '../../bridge';
import { voiceLamp, voiceSource } from '../../domain/voiceState';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, ErrBar, InfoTip, Tabs } from '../../ui';
import { ActionBar, MicroLabel, StatusLamp, YellowKey } from '../../ui/game';
import { SettingsCtx } from '../settings/ctx';
import { SettingsOverlays } from '../settings/SettingsOverlays';
import page from '../settings/Page.module.css';
import type { GroupId } from '../settings/registry';
import { Loading } from './Bits';
import { contourUrl } from './contour';
import { backendIndicator, STEPS, STEP_IDS, pad2 } from './copy';
import { GuideCard } from './GuideCard';
import { MediaIn, Primary, useGuideMotion } from './guideMotion';
import { Frame, StepChar, StepChat, StepDone } from './Steps';
import { StepVoice } from './StepVoice';
import { stepMarks } from './marks';
import { blockerText, GUIDE_PERMS, useGuideSettings, type GuideSettings } from './useGuideSettings';
import { useOnboarding, type Onboarding } from './useOnboarding';
import styles from './Page.module.css';

/** 首次设置: the native guide window opens main.html#/onboarding; every row saves the same value the settings page does. */
export function OnboardingPage() {
  const o = useOnboarding();
  const { run } = o;
  const step = o.s?.step;
  // The guide's only rows a settings jump can reach are its permission rows on 声音; 'perms' is the settings page's list of them.
  const [seek, setSeek] = useState<PermissionKind | null>(null);
  const goRow = useCallback(
    (id: string, group?: GroupId) => {
      const kind = id === 'perms' ? GUIDE_PERMS[0] : GUIDE_PERMS.find((k) => k === id);
      if (group !== 'perm' || !kind) return;
      if (step !== 3) void run('goto', (ops) => ops.goto(3));
      setSeek(kind);
    },
    [run, step],
  );
  useEffect(() => {
    if (!seek || step !== 3) return;
    const row = document.querySelector(`[data-row="${seek}"]`);
    if (!row) return;
    row.scrollIntoView?.({ block: 'center' });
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

let contour: string | undefined;

function Guide({ o, g }: { o: Onboarding; g: GuideSettings }) {
  const { t } = useTranslation(['onboarding', 'common']);
  const { s, run } = o;
  const step: OnboardingStep = s?.step ?? 1;
  const root = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLDivElement>(null);
  const out = useGuideMotion(root);
  const roster = o.characters?.length ?? 0;
  const missing = g.ctx.perms.filter((p) => GUIDE_PERMS.includes(p.kind) && (p.state === 'denied' || p.state === 'notDetermined'));
  // Her voice and 按住说话 work only with 对话 and the voice plug-in on.
  const plugins = usePlugins();
  const voiceOn = g.talks && plugins.voice;
  const chatReady = !g.talks || g.configured || g.test.state === 'ok';
  const marks = s ? stepMarks(s, { chat: !chatReady, voice: voiceOn && missing.length > 0 }) : null;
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
    const reads = voiceOn && o.current?.voice && g.ctx.model.value('mute') !== true && voice != null && voiceLamp(voice, null)[0] === 'ok';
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
  // A step cell or E onto the next step passes this one, as 下一步 does; any other cell only jumps.
  const onTab = (id: string) => {
    const n = Number(id) as OnboardingStep;
    if (!live || n === step) return;
    if (n === step + 1 && canNext) advance();
    else goto(n);
  };

  const C = STEPS[step];
  const stepLabel = (n: OnboardingStep) => t(`steps.${STEPS[n].id}.label`);
  let body;
  if (!s)
    body = (
      <section className={styles.step}>
        <GuideCard n={0} title={t('common:nav.firstTimeSetup')} />
        <Frame n={1}>{o.loadError ? <ErrBar message={o.loadError} onRetry={o.reload} /> : <Loading tip={t('page.loading')} />}</Frame>
      </section>
    );
  else if (step === 4) body = <StepDone o={o} g={g} missing={missing} goto={goto} />;
  else
    body = (
      <section className={styles.step}>
        <GuideCard n={step} en={C.en} title={t(`steps.${C.id}.title`)} lead={C.id === 'done' ? undefined : t(`steps.${C.id}.lead`)} tag="skip" />
        {step === 1 ? <StepChar o={o} /> : step === 2 ? <StepChat g={g} /> : <StepVoice g={g} her={o.current} />}
      </section>
    );

  const next = (reason: string) => (
    <Primary>
      <YellowKey label={t('common:actions.next')} micro="Next" icon="chev" busy={o.busy === 'advance'} disabled={!canNext} disabledReason={reason} onClick={() => advance()} />
    </Primary>
  );
  let right = null;
  if (live && step === 1) right = roster > 0 ? next('') : <>
      <Btn onClick={() => advance(true)}>{t('page.importLater')}</Btn>
      {next(t('page.importFirst'))}
    </>;
  if (live && step === 2)
    right = chatReady || !g.blocker ? next('') : <>
      <Btn onClick={() => advance(true)}>{t('page.setUpLater')}</Btn>
      {next(t('page.blockerOr', { why: blockerText(g.blocker) }))}
    </>;
  if (live && step === 3) right = next('');
  if (live && step === 4) {
    const talk = g.talks && (g.configured || g.test.state === 'ok');
    right = (
      <>
        <Btn go disabled={o.busy !== null} onClick={() => complete('home')}>
          {t('page.openMain')}
        </Btn>
        <Primary>
          <YellowKey label={talk ? t('page.startChat') : t('common:actions.finish')} micro={talk ? 'Talk' : 'Done'} icon={talk ? 'g-chat' : 'check'} busy={o.busy === 'complete'} onClick={() => complete(talk ? 'talk' : undefined)} />
        </Primary>
      </>
    );
  }
  const error = o.opError ?? s?.completionError ?? null;
  const lamp = backendIndicator(g.backendStatus);

  return (
    <div ref={root} className={styles.root} data-page="onboarding" data-step={s ? step : undefined} role="region" aria-label={t('page.region', { step: t(`steps.${C.id}.title`) })}>
      <div className={page.page}>
        <div className={page.wall} data-g="blur" data-theme="dark" aria-hidden="true" />
        <div className={styles.win}>
          <header className={styles.cmd} data-theme="dark">
            <span className={styles.brand}>
              <b>{t('common:nav.firstTimeSetup')}</b>
              <MicroLabel>Setup / Agentic Complex</MicroLabel>
            </span>
            <nav className={styles.plate} aria-label={t('page.steps')}>
              {marks && (
                <Tabs
                  variant="steps"
                  label={t('page.steps')}
                  value={String(step)}
                  onChange={onTab}
                  tabs={STEP_IDS.map((n) => ({ id: String(n), label: stepLabel(n), icon: STEPS[n].icon, step: marks[n], ariaLabel: `${pad2(n)} ${stepLabel(n)}` }))}
                />
              )}
            </nav>
            <span className={styles.rt}>
              <span className={styles.lamp} title={t('page.backend')} role="status" aria-atomic="true">
                <StatusLamp state={lamp.tone} label={lamp.text} onDark />
              </span>
              <Btn disabled={!live} onClick={askSkip}>
                {t('page.skipGuide')}
              </Btn>
            </span>
          </header>
          <i className={styles.tri} aria-hidden="true" />
          <div className={styles.stage} style={{ '--guide-contour': (contour ??= contourUrl(900, 700, 3.4)) } as CSSProperties}>
            <div key={at} ref={media} className={styles.view}>
              <MediaIn root={media} turned={shown.turned} />
              {body}
            </div>
          </div>
          <ActionBar
            label={t('page.actions')}
            micro="Setup"
            left={
              <>
                {live && step > 1 && (
                  <Btn label={t('page.back')} disabled={o.busy !== null} onClick={back}>
                    ‹ {t('page.back')}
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
              </>
            }
            right={right}
          />
        </div>
      </div>
    </div>
  );
}
