import type { OnboardingStep } from '../../bridge';
import type { VisualStateKey } from '../../domain';
import i18next from '../../i18n';
import type { GuideBackendStatus } from './useGuideBackend';
import type { IconName } from '../../ui';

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
  id: 'char' | 'chat' | 'voice' | 'done';
  icon: IconName;
}

export const STEPS: Record<OnboardingStep, StepCopy> = {
  1: { id: 'char', icon: 'character' },
  2: { id: 'chat', icon: 'kernel' },
  3: { id: 'voice', icon: 'voice' },
  4: { id: 'done', icon: 'ok' },
};

export const STEP_IDS: OnboardingStep[] = [1, 2, 3, 4];
