import type { IconName } from '../../ui';
import type { OnboardingStep } from '../../bridge';
import type { VisualStateKey } from '../../domain';
import i18next from '../../i18n';
import type { GuideBackendStatus } from './useGuideBackend';

const BACKEND_TONE: Record<GuideBackendStatus, VisualStateKey> = {
  checking: 'running',
  ready: 'ok',
  offline: 'broken',
  diagnosticsError: 'warning',
  refused: 'warning',
  restarting: 'running',
  restartPending: 'warning',
};

export const backendIndicator = (status: GuideBackendStatus): { tone: VisualStateKey; text: string } => ({
  tone: BACKEND_TONE[status],
  text: i18next.t(`onboarding:backend.${status}`),
});

interface StepCopy {
  /** The step's key in the onboarding table: its cell's name, title and lead. */
  id: 'welcome' | 'char' | 'chat' | 'voice' | 'done';
  icon: IconName;
}

export const STEPS: Record<OnboardingStep, StepCopy> = {
  1: { id: 'welcome', icon: 'star' },
  2: { id: 'char', icon: 'user' },
  3: { id: 'chat', icon: 'g-chat' },
  4: { id: 'voice', icon: 'voice' },
  5: { id: 'done', icon: 'check' },
};

export const STEP_IDS: OnboardingStep[] = [1, 2, 3, 4, 5];

/** The closing screen's title and line: whether she is on the desktop and can talk. */
export function doneCopy(name: string | null, talks: boolean): { title: string; lead: string } {
  if (!name) return { title: i18next.t('onboarding:done.noCharTitle'), lead: i18next.t('onboarding:done.noCharLead') };
  return { title: i18next.t('onboarding:done.title', { name }), lead: talks ? i18next.t('onboarding:done.talks', { name }) : i18next.t('onboarding:done.desktopOnly', { name }) };
}
