import './shell/pageException';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import './design/tokens.css';
import './design/base.css';
import i18n, { setCharacterGender } from './i18n';
import { getBridge, loadFakeBridge } from './bridge';
import { followSettings } from './data/accessReset';
import { refetchFailedWhenAgentdUp } from './data/agentdUp';
import { rereadOnCharacterSwitch } from './data/characterSwitch';
import { createQueryClient } from './data/queryClient';
import { trackKeyboardFocus } from './design/keyboardFocus';
import { followReducedMotion } from './design/reduceMotion';
import { RootErrorBoundary } from './shell/ErrorPage';
import { LanguageRoot } from './shell/LanguageRoot';
import { followDevMode } from './shell/devMode';
import { watchPageInUse } from './shell/pageInUse';
import { createAppRouter } from './shell/router';
import { followUiSounds } from './shell/uiSound';
import { applyInitialTheme } from './shell/useSystemTheme';

await loadFakeBridge();
const router = createAppRouter();
const queryClient = createQueryClient();
refetchFailedWhenAgentdUp(queryClient, (cb) => getBridge().app.onRuntime(cb));
rereadOnCharacterSwitch(queryClient, (cb) => getBridge().app.onRuntime(cb));
getBridge().app.onRuntime((s) => setCharacterGender(s.character.gender));
followSettings(queryClient, (cb) => getBridge().settings.onChange(cb));
// Text the shell and agentd send (settings rows, errors) comes in the display language.
i18n.on('languageChanged', () => void queryClient.invalidateQueries());
applyInitialTheme();
followReducedMotion();
trackKeyboardFocus();
watchPageInUse();
void followUiSounds();
// A plain browser's demo bridge saves nothing: the mode stays on there.
if (window.agenticComplex) await followDevMode();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <LanguageRoot>
          <RouterProvider router={router} />
        </LanguageRoot>
      </QueryClientProvider>
    </RootErrorBoundary>
  </StrictMode>,
);
