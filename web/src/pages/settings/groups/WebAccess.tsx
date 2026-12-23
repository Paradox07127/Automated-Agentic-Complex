import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { get, put } from '../../../bridge/agentd';
import type { AgentWebSearchResponse } from '../../../bridge/agentd-routes.generated';
import i18next from '../../../i18n';
import { Btn, Field, Select } from '../../../ui';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { RowSource } from '../RowSource';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';

/** capabilities.features.web_access (capabilities.py describe). */
interface WebFeature { mode: string; search_via: 'kernel' | 'agentd' | null; fetch_via: 'kernel' | 'agentd' | null; backend_required: boolean }
/** GET /agent/web-search (tool_gateway/web.py WebSearchSettings.public). */
type SearchBackend = AgentWebSearchResponse;

const LEVELS = ['off', 'search', 'search_and_fetch'] as const;
const PROVIDERS = [
  { value: 'brave', label: 'Brave' },
  { value: 'tavily', label: 'Tavily' },
  { value: 'exa', label: 'Exa' },
  { value: 'searxng', label: 'SearXNG' },
];

/** 联网's rows: how far she may go online; the search service only when the kernel has no search of its own. */
function WebAccessSection() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { runtime, ro, model, agentdOff } = useSettings();
  const c = useControls();
  const web = (runtime?.wire.capabilities as { features?: { web_access?: WebFeature } } | undefined)?.features?.web_access;
  const [backend, setBackend] = useState<SearchBackend | null>(null);
  const [readFailed, setReadFailed] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const read = useCallback(
    () =>
      void get<SearchBackend>('/agent/web-search').then(
        (b) => {
          setBackend(b);
          setReadFailed(null);
        },
        (e) => setReadFailed(failure(e).text),
      ),
    [],
  );
  const needsService = web?.mode !== 'off' && web?.search_via === 'agentd';
  // Read again each time the backend comes back.
  useEffect(() => {
    if (!agentdOff && needsService) read();
  }, [agentdOff, needsService, read]);
  /** Resolves whether it was saved. */
  const save = async (body: Partial<{ provider: string | null; url: string; key: string }>): Promise<boolean> => {
    setSaving(true);
    try {
      setBackend(await put<SearchBackend>('/agent/web-search', body));
      if ('key' in body) {
        model.notify({ message: body.key ? t('apiKey.saved') : t('apiKey.removed'), severity: body.key ? 'success' : undefined });
      } else {
        model.notify({ message: t('shared.changed', { label: 'url' in body ? t('webAccess.url') : t('webAccess.searchService') }), severity: 'success' });
      }
      return true;
    } catch (e) {
      model.notify({ message: t('webAccess.saveFailed', { error: failure(e).text }), severity: 'danger', persistent: true });
      return false;
    } finally {
      setSaving(false);
    }
  };
  const via = (v: WebFeature['search_via']) => (v === 'kernel' ? t('webAccess.viaKernel') : v === 'agentd' ? t('webAccess.searchService') : null);
  const searchVia = via(web?.search_via ?? null);
  const desc = !web || web.mode === 'off' ? i18next.t('settings:rowDesc.webAccess')
    : web.backend_required ? t('webAccess.noSearch')
    : [searchVia && t('webAccess.searchVia', { via: searchVia }), web.fetch_via && t('webAccess.fetchVia', { via: web.fetch_via === 'kernel' ? t('webAccess.viaKernel') : t('webAccess.builtIn') })].filter(Boolean).join(' │ ');
  // agentd drops the saved key whenever the service changes, so a switch asks as 移除 does.
  const removeKey = (provider?: string | null) =>
    model.ask({
      title: t('apiKey.removeTitle', { name: PROVIDERS.find((o) => o.value === backend?.provider)?.label ?? backend?.provider ?? '' }),
      danger: true,
      warning: t('apiKey.removeWarning'),
      note: i18next.t(provider === undefined ? 'settings:webSearch.removeNote' : 'settings:webSearch.switchNote'),
      confirmLabel: t('common:actions.remove'),
      onConfirm: async () => void (await save(provider === undefined ? { key: '' } : { provider })),
    });
  const pickProvider = (v: string) => (backend?.key_set ? removeKey(v || null) : void save({ provider: v || null }));
  return (
    <>
      <SetRow id="webAccess" title={labelOf('webAccess')} desc={desc} descTone={web?.backend_required ? 'attention' : undefined} control={c.seg('webAccess', LEVELS.map((value) => ({ value, label: t(`webAccess.level.${value}`) })))} />
      {needsService && !backend && readFailed && (
        <SetRow
          id="webSearchProvider"
          title={t('webAccess.searchService')}
          desc={t('webAccess.readFailed', { error: readFailed })}
          descTone="bad"
          indent
          control={
            <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={read}>
              {t('common:actions.retry')}
            </Btn>
          }
        />
      )}
      {needsService && backend && (
        <>
          <SetRow
            id="webSearchProvider"
            title={t('webAccess.searchService')}
            desc={i18next.t('settings:rowDesc.webSearchProvider')}
            indent
            control={<Select label={t('webAccess.searchService')} value={backend.provider ?? ''} options={[{ value: '', label: t('common:status.notSetUp') }, ...PROVIDERS]} disabled={ro || saving} onChange={pickProvider} />}
          />
          {backend.provider === 'searxng' && (
            <SetRow
              id="webSearchUrl"
              title={t('webAccess.url')}
              desc={i18next.t('settings:rowDesc.webSearchUrl')}
              indent
              control={
                <Field key={backend.url ?? ''} label={t('webAccess.url')} placeholder="http://127.0.0.1:8888" defaultValue={backend.url ?? ''} disabled={ro || saving} spellCheck={false}
                  onBlur={(e) => { const v = e.currentTarget.value.trim(); if (v && v !== backend.url) void save({ url: v }); else e.currentTarget.value = backend.url ?? ''; }}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
              }
            />
          )}
          {backend.provider && backend.provider !== 'searxng' && (
            <SetRow
              id="webSearchKey"
              title={t('webAccess.key')}
              desc={i18next.t('settings:rowDesc.webSearchKey')}
              indent
              control={
                <>
                  <Field key={String(backend.key_set)} label={t('webAccess.key')} type="password" placeholder={backend.key_set ? t('common:status.saved') : t('webAccess.pasteKey')} disabled={ro || saving} spellCheck={false}
                    onBlur={(e) => { const input = e.currentTarget; const v = input.value.trim(); if (v) void save({ key: v }).then((ok) => { if (ok) input.value = ''; }); }}
                    onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
                  {backend.key_set && (
                    <Btn variant="danger" tail="del" disabled={ro || saving} onClick={() => removeKey()}>
                      {t('common:actions.remove')}
                    </Btn>
                  )}
                </>
              }
            />
          )}
        </>
      )}
    </>
  );
}

/** 角色能做的 in 设置 › AI 引擎: whether she may ask you, and how far she may go online; no plug-in holds them. */
export function AgentActSection() {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const c = useControls();
  return (
    <SetSection title={i18next.t('settings:sections.act')}>
      <RowSource of="agentd">
        <SetRow
          id="k_ask"
          title={labelOf('k_ask')}
          desc={model.value('k_ask') === false ? t('act.ask.descOff') : t('act.ask.descOn')}
          info={t('act.ask.info')}
          control={c.toggle('k_ask', labelOf('k_ask'))}
        />
        <WebAccessSection />
      </RowSource>
    </SetSection>
  );
}
