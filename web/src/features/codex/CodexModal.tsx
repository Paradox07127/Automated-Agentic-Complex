import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { post } from '../../bridge/agentd';
import type { ErrorRecordRow } from '../../bridge/logs';
import { fillKeys } from '../../guide/engine';
import { REPLAY_GUIDE, startTour } from '../../guide/GuideLayer';
import { pageTour } from '../../guide/tours';
import { ONBOARDING_ROW } from '../../shell/CmdPalette.data';
import { useSavedSettings } from '../../shell/hotkeys';
import { navigate, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { MODAL_ROOT_ID } from '../../ui';
import { FixCard } from '../fix';
import { OPEN_HELP } from '../help/open';
import { CodexShell } from './CodexShell';
import type { CodexOpenDetail, CodexRemoteBundle, CodexTab } from './types';
import styles from './CodexModal.module.css';

const RECENT = 5;

export function recentErrors(records: readonly ErrorRecordRow[]): ErrorRecordRow[] {
  const seen = new Set<string>();
  const out: ErrorRecordRow[] = [];
  for (const r of [...records].sort((a, b) => b.at - a.at)) {
    if (seen.has(r.code)) continue;
    seen.add(r.code);
    out.push(r);
    if (out.length === RECENT) break;
  }
  return out;
}

interface CodexUpdateResponse {
  cached_version?: string | null;
  bundle?: CodexRemoteBundle | null;
  ok?: boolean;
  offline?: boolean;
}

export function CodexModal({
  page,
  startOpen = false,
  initialDetail,
}: {
  page: string | undefined;
  startOpen?: boolean;
  initialDetail?: CodexOpenDetail | null;
}) {
  const { t, i18n } = useTranslation(['features', 'settings']);
  const [open, setOpen] = useState(startOpen);
  const [detail, setDetail] = useState<CodexOpenDetail>(initialDetail ?? {});
  const [remoteBundle, setRemoteBundle] = useState<CodexRemoteBundle | null>(null);
  const [syncState, setSyncState] = useState<'builtin' | 'syncing' | 'synced' | 'offline'>('builtin');
  const plugins = usePlugins();
  const saved = useSavedSettings();

  const errQ = useQuery({
    queryKey: ['diag', 'errors'],
    queryFn: () => getBridge().logs.errors(),
    enabled: open,
  });
  const recent = errQ.data ? recentErrors(errQ.data.records) : [];

  // Offline-first: read any cached online bundle immediately via agentd, then trigger background sync if online.
  const runSync = useCallback(async (force: boolean) => {
    setSyncState('syncing');
    try {
      const bridge = getBridge();
      const res = await bridge.agentd.request<CodexUpdateResponse>('POST', '/codex/sync', { force });
      if (res.status >= 200 && res.status < 300 && res.body) {
        if (res.body.bundle) setRemoteBundle(res.body.bundle);
        setSyncState(res.body.offline ? 'offline' : res.body.bundle ? 'synced' : 'builtin');
        if (force && res.body.offline) {
          toast('当前离线，已使用内置终端指南');
        } else if (force && res.body.bundle) {
          toast(`终端指南已同步（${res.body.bundle.version}）`);
        }
      } else {
        setSyncState('offline');
      }
    } catch {
      setSyncState('offline');
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void getBridge()
      .agentd.request<CodexUpdateResponse>('GET', '/codex/updates')
      .then((res) => {
        if (!alive) return;
        if (res.status >= 200 && res.status < 300 && res.body?.bundle) {
          setRemoteBundle(res.body.bundle);
          setSyncState('synced');
        }
      })
      .catch(() => {});
    // Trigger throttled on-demand sync (6h cooldown on agentd side, silent offline fallback).
    void runSync(false);
    return () => {
      alive = false;
    };
  }, [open, runSync]);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const next = (ev as CustomEvent<CodexOpenDetail | undefined>).detail ?? {};
      setDetail(next);
      setOpen(true);
    };
    window.addEventListener(OPEN_HELP, onOpen);
    return () => window.removeEventListener(OPEN_HELP, onOpen);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  if (!open) return null;

  const close = () => setOpen(false);

  const handleNavigate = (target: NavTarget) => {
    close();
    navigate(target);
  };

  const handleTour = (tourId: string) => {
    close();
    startTour(tourId);
  };

  const handleAskCharacter = (prompt: string) => {
    close();
    if (!plugins.light_ai && !plugins.harness_bridge) {
      navigate({ page: 'settings', group: 'kernel', item: 'svc' });
      toast('请先在 AI 引擎中开启并配置模型后再向角色提问');
      return;
    }
    navigate({ page: 'chat' });
    void post('/say', { text: prompt }).catch(() => {
      toast('发送失败，请在对话页重试', { severity: 'danger' });
    });
  };

  const hasPageTour = !!pageTour(page);
  const handleReplayPageTour = () => {
    close();
    window.dispatchEvent(new Event(REPLAY_GUIDE));
  };

  const defaultTab: CodexTab = detail.tab ?? (detail.entryId ? 'manual' : detail.guideId ? 'guides' : page === 'diag' ? 'notice' : 'start');

  const diagnosticsSlot = (
    <div className={styles.fixes}>
      {errQ.data && recent.length === 0 && <div className={styles.noErrors}>{t('help.noErrors')}</div>}
      {errQ.isError && <div className={styles.noErrors}>{t('help.errorsUnread')}</div>}
      {recent.map((r) => (
        <FixCard key={r.code} code={r.code} detail={[r.message, r.detail].filter(Boolean).join('\n')} onNav={close} />
      ))}
    </div>
  );

  const modal = (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('help.title')}
      data-codex-modal=""
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className={styles.frame}>
        <CodexShell
          mode="embedded"
          initialTab={defaultTab}
          initialEntryId={detail.entryId}
          initialGuideId={detail.guideId}
          initialGoal={detail.goal}
          initialQuery={detail.query}
          initialSection={detail.section}
          plugins={plugins}
          formatKeys={(text) => fillKeys(text, saved)}
          remoteBundle={remoteBundle}
          syncState={syncState}
          onSync={() => void runSync(true)}
          onNavigate={handleNavigate}
          onStartTour={handleTour}
          onAskCharacter={handleAskCharacter}
          onReplayPageTour={hasPageTour ? handleReplayPageTour : undefined}
          onReplayOnboarding={() => handleNavigate(ONBOARDING_ROW)}
          onClose={close}
          diagnosticsSlot={diagnosticsSlot}
          errorCount={recent.length}
          defaultLang={i18n.language.startsWith('en') ? 'en' : 'zh'}
        />
      </div>
    </div>
  );

  const root = document.getElementById(MODAL_ROOT_ID);
  return root ? createPortal(modal, root) : modal;
}
