import { lazyRouteComponent } from '@tanstack/react-router';
import { pageRoute } from '../../shell/types';

// The native guide window opens main.html#/onboarding on its own `onboarding` bridge surface.
export const route = pageRoute('onboarding', lazyRouteComponent(() => import('./Page'), 'OnboardingPage'));
