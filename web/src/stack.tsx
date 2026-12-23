import { lazy, StrictMode, Suspense, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import './design/tokens.css';
import './design/base.css';
import { followCharacterGender } from './i18n';
import { getBridge, loadFakeBridge } from './bridge';
import { trackKeyboardFocus } from './design/keyboardFocus';
import { followReducedMotion } from './design/reduceMotion';
import { LanguageRoot } from './shell/LanguageRoot';
import { StackErrorBoundary } from './surfaces/stack/StackErrorBoundary';
import { applyInitialTheme } from './shell/useSystemTheme';
import { loadKit } from './ui/kit/sprites';

// Native loads each desktop panel with its own hash path: `#/bubble`, `#/chip`, `#/dock`, `#/cmd`, `#/console`,
// `#/camera`, `#/resize`, `#/photo`, `#/annotate`, `#/title`, `#/grant`, `#/cards`. Each panel loads only its own Root's chunk.
const path = window.location.hash.replace(/^#/, '').split('?')[0];

await loadFakeBridge();
// `#/title` has no bridge: its text comes in its URL.
if (path !== '/title' && getBridge().capabilities.avatar) {
  followCharacterGender(() => getBridge().character.list(), (cb) => getBridge().app.onRuntime(cb));
}
applyInitialTheme();
followReducedMotion();
void loadKit();
trackKeyboardFocus();

type RootModule = Promise<{ default: ComponentType }>;
const ROOTS: Record<string, () => RootModule> = {
  '/bubble': () => import('./surfaces/desktop/BubbleRoot').then((m) => ({ default: m.BubbleRoot })),
  '/dock': () => import('./surfaces/desktop/DockRoot').then((m) => ({ default: m.DockRoot })),
  '/chip': () => import('./surfaces/desktop/ChipRoot').then((m) => ({ default: m.ChipRoot })),
  '/cmd': () => import('./surfaces/desktop/CmdRoot').then((m) => ({ default: m.CmdRoot })),
  '/console': () => import('./surfaces/desktop/ConsoleRoot').then((m) => ({ default: m.ConsoleRoot })),
  '/camera': () => import('./surfaces/desktop/CameraRoot').then((m) => ({ default: m.CameraRoot })),
  '/resize': () => import('./surfaces/desktop/ResizeRoot').then((m) => ({ default: m.ResizeRoot })),
  '/photo': () => import('./surfaces/desktop/PhotoRoot').then((m) => ({ default: m.PhotoRoot })),
  '/annotate': () => import('./surfaces/desktop/AnnotateRoot').then((m) => ({ default: m.AnnotateRoot })),
  '/title': () => import('./surfaces/desktop/TitleRoot').then((m) => ({ default: m.TitleRoot })),
  '/grant': () => import('./surfaces/desktop/GrantRoot').then((m) => ({ default: m.GrantRoot })),
  '/cards': () => import('./surfaces/desktop/CardsRoot').then((m) => ({ default: m.CardsRoot })),
};
const loader = ROOTS[path ?? ''];
const Root = loader ? lazy(loader) : null;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StackErrorBoundary>
      {/* Nothing until the chunk arrives; native counts the page alive once its Root subscribes to the anchor. */}
      <Suspense fallback={null}>
        <LanguageRoot>{Root && <Root />}</LanguageRoot>
      </Suspense>
    </StackErrorBoundary>
  </StrictMode>,
);
