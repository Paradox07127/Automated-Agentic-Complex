import './shell/pageException';
import { lazy, StrictMode, Suspense, useState, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import './design/tokens.css';
import './design/base.css';
import { setCharacterGender } from './i18n';
import { getBridge, loadFakeBridge } from './bridge';
import { trackKeyboardFocus } from './design/keyboardFocus';
import { followReducedMotion } from './design/reduceMotion';
import { LanguageRoot } from './shell/LanguageRoot';
import { followDevMode } from './shell/devMode';
import { StackErrorBoundary } from './surfaces/desktop/StackErrorBoundary';
import { applyInitialTheme } from './shell/useSystemTheme';

// Native loads each desktop panel with its own hash path: `#/bubble`, `#/chip`, `#/dock`, `#/mood`, `#/cmd`, `#/console`,
// `#/camera`, `#/photo`, `#/annotate`, `#/title`, `#/grant`, `#/cards`, `#/dance`, `#/water`, `#/downloads`, `#/collab`. Each panel loads only its own Root's chunk.
const path = window.location.hash.replace(/^#/, '').split('?')[0];

await loadFakeBridge();
// `#/title` has no bridge: its text comes in its URL. `#/collab` has its own, which reaches nothing else.
if (path !== '/title' && path !== '/collab') getBridge().app.onRuntime((s) => setCharacterGender(s.character.gender));
applyInitialTheme();
followReducedMotion();
trackKeyboardFocus();
if (path === '/console') void followDevMode();

type RootModule = Promise<{ default: ComponentType }>;
const ROOTS: Record<string, () => RootModule> = {
  '/bubble': () => import('./surfaces/desktop/BubbleRoot').then((m) => ({ default: m.BubbleRoot })),
  '/dock': () => import('./surfaces/desktop/DockRoot').then((m) => ({ default: m.DockRoot })),
  '/chip': () => import('./surfaces/desktop/ChipRoot').then((m) => ({ default: m.ChipRoot })),
  '/mood': () => import('./surfaces/desktop/MoodRoot').then((m) => ({ default: m.MoodRoot })),
  '/cmd': () => import('./surfaces/desktop/CmdRoot').then((m) => ({ default: m.CmdRoot })),
  '/console': () => import('./surfaces/desktop/ConsoleRoot').then((m) => ({ default: m.ConsoleRoot })),
  '/camera': () => import('./surfaces/desktop/CameraRoot').then((m) => ({ default: m.CameraRoot })),
  '/photo': () => import('./surfaces/desktop/PhotoRoot').then((m) => ({ default: m.PhotoRoot })),
  '/annotate': () => import('./surfaces/desktop/AnnotateRoot').then((m) => ({ default: m.AnnotateRoot })),
  '/title': () => import('./surfaces/desktop/TitleRoot').then((m) => ({ default: m.TitleRoot })),
  '/grant': () => import('./surfaces/desktop/GrantRoot').then((m) => ({ default: m.GrantRoot })),
  '/cards': () => import('./surfaces/desktop/CardsRoot').then((m) => ({ default: m.CardsRoot })),
  '/dance': () => import('./surfaces/desktop/DanceRoot').then((m) => ({ default: m.DanceRoot })),
  '/water': () => import('./surfaces/desktop/WaterRoot').then((m) => ({ default: m.WaterRoot })),
  '/downloads': () => import('./surfaces/desktop/DownloadsRoot').then((m) => ({ default: m.DownloadsRoot })),
  '/visitor': () => import('./surfaces/desktop/VisitorRoot').then((m) => ({ default: m.VisitorRoot })),
  '/collab': () => import('./surfaces/desktop/CollabBar').then((m) => ({ default: m.CollabBar })),
};
const loader = ROOTS[path ?? ''];
// Loaded before the first render: React may hold back what replaces a Suspense fallback for 300 ms.
const loaded = await loader?.().catch(() => null);
// A chunk can fail before the panel mounts. A retry remounts this loader inside the boundary.
function Panel() {
  const [Root] = useState(() => loaded?.default ?? (loader ? lazy(loader) : null));
  return Root && <Suspense fallback={null}><Root /></Suspense>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StackErrorBoundary>
      <LanguageRoot><Panel /></LanguageRoot>
    </StackErrorBoundary>
  </StrictMode>,
);
