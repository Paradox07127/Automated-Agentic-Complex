import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CodexShell } from './features/codex/CodexShell';
import type { CodexTab } from './features/codex/types';

function readParams() {
  const params = new URLSearchParams(window.location.search || window.location.hash.split('?')[1] || '');
  const tabRaw = params.get('tab');
  const tab: CodexTab | undefined =
    tabRaw === 'start' || tabRaw === 'showcase' || tabRaw === 'manual' || tabRaw === 'guides' || tabRaw === 'notice' ? tabRaw : undefined;
  const entryId = params.get('entry') ?? undefined;
  const guideId = params.get('guide') ?? undefined;
  const query = params.get('q') ?? undefined;
  const lang = params.get('lang') === 'en' ? 'en' : 'zh';
  return { tab, entryId, guideId, query, lang } as const;
}

const init = readParams();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CodexShell
      mode="web"
      initialTab={init.tab}
      initialEntryId={init.entryId}
      initialGuideId={init.guideId}
      initialQuery={init.query}
      defaultLang={init.lang}
    />
  </StrictMode>,
);
