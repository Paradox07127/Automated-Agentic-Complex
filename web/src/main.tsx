import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import './design/tokens.css';
import './design/base.css';
import i18n, { setCharacterGender } from './i18n';
import { getBridge, loadFakeBridge } from './bridge';
import { refetchFailedWhenAgentdUp } from './data/agentdUp';
import { rereadOnCharacterSwitch } from './data/characterSwitch';
import { createQueryClient } from './data/queryClient';
import { trackKeyboardFocus } from './design/keyboardFocus';
import { followReducedMotion } from './design/reduceMotion';
import { resetOnAccessChange } from './data/accessReset';
import { RootErrorBoundary } from './shell/ErrorPage';
import { LanguageRoot } from './shell/LanguageRoot';
import { isDevMode } from './shell/devMode';
import { watchPageInUse } from './shell/pageInUse';
import { createAppRouter } from './shell/router';
import { applyInitialTheme } from './shell/useSystemTheme';
import { loadKit } from './ui/kit/sprites';

await loadFakeBridge();
const router = createAppRouter();
const queryClient = createQueryClient();
refetchFailedWhenAgentdUp(queryClient, (cb) => getBridge().app.onRuntime(cb));
rereadOnCharacterSwitch(queryClient, (cb) => getBridge().app.onRuntime(cb));
getBridge().app.onRuntime((s) => setCharacterGender(s.character.gender));
resetOnAccessChange(queryClient, (cb) => getBridge().settings.onChange(cb));
// Text the shell and agentd send (settings rows, errors) comes in the display language.
i18n.on('languageChanged', () => void queryClient.invalidateQueries());
applyInitialTheme();
followReducedMotion();
void loadKit();
trackKeyboardFocus();
watchPageInUse();
if (getBridge().surface === 'main') void getBridge().app.setDevMode(isDevMode());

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
