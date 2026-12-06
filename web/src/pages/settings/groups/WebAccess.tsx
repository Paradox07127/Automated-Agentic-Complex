import { useCallback, useEffect, useState } from 'react';
import { get, put } from '../../../bridge/agentd';
import { Btn, Field, Select } from '../../../ui';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';

/** capabilities.features.web_access (capabilities.py describe). */
interface WebFeature { mode: string; search_via: 'kernel' | 'agentd' | null; fetch_via: 'kernel' | 'agentd' | null; backend_required: boolean }
/** GET /agent/web-search (tool_gateway/web.py WebSearchSettings.public). */
interface SearchBackend { provider: string | null; url: string | null; key_set: boolean }

const LEVELS = [
  { value: 'off', label: '关闭' },
  { value: 'search', label: '仅搜索' },
  { value: 'search_and_fetch', label: '搜索并读网页' },
];
const PROVIDERS = [
  { value: '', label: '未配置' },
  { value: 'brave', label: 'Brave' },
  { value: 'tavily', label: 'Tavily' },
  { value: 'exa', label: 'Exa' },
  { value: 'searxng', label: 'SearXNG' },
];

/** 联网: how far she may go online; the search service only when the kernel has no search of its own. */
export function WebAccessSection() {
  const { runtime, ro, model, agentdOff } = useSettings();
  const c = useControls();
  const web = (runtime?.wire.capabilities as { features?: { web_access?: WebFeature } } | undefined)?.features?.web_access;
  const [backend, setBackend] = useState<SearchBackend | null>(null);
  const [readFailed, setReadFailed] = useState<string | null>(null);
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
  // Read again each time the backend comes back.
  useEffect(() => {
    if (!agentdOff) read();
  }, [agentdOff, read]);
  const save = async (body: Partial<{ provider: string | null; url: string; key: string }>) => {
    try {
      setBackend(await put<SearchBackend>('/agent/web-search', body));
    } catch (e) {
      model.notify({ message: `搜索服务未保存：${e instanceof Error ? e.message : String(e)}`, severity: 'danger', persistent: true });
    }
  };
  const via = (v: WebFeature['search_via']) => (v === 'kernel' ? '当前内核自带' : v === 'agentd' ? '搜索服务' : null);
  const desc = !web || web.mode === 'off' ? undefined
    : web.backend_required ? '当前内核没有自带搜索，配置搜索服务后可用'
    : [via(web.search_via) && `搜索：${via(web.search_via)}`, web.fetch_via && `读网页：${web.fetch_via === 'kernel' ? '当前内核自带' : '内置'}`].filter(Boolean).join(' │ ');
  const needsService = web?.mode !== 'off' && web?.search_via === 'agentd';
  return (
    <SetSection title="联网">
      <SetRow id="webAccess" title={labelOf('webAccess')} desc={desc} descTone={web?.backend_required ? 'attention' : undefined} control={c.seg('webAccess', LEVELS)} />
      {needsService && !backend && readFailed && (
        <SetRow
          id="webSearchProvider"
          title="搜索服务"
          desc={`读取失败：${readFailed}`}
          descTone="bad"
          indent
          control={
            <Btn disabled={agentdOff} disabledReason="后台服务未运行" onClick={read}>
              重试
            </Btn>
          }
        />
      )}
      {needsService && backend && (
        <>
          <SetRow
            id="webSearchProvider"
            title="搜索服务"
            indent
            control={<Select label="搜索服务" value={backend.provider ?? ''} options={PROVIDERS} disabled={ro} onChange={(v) => void save({ provider: v || null })} />}
          />
          {backend.provider === 'searxng' && (
            <SetRow
              id="webSearchUrl"
              title="服务地址"
              indent
              control={
                <Field key={backend.url ?? ''} label="服务地址" placeholder="http://127.0.0.1:8888" defaultValue={backend.url ?? ''} disabled={ro} spellCheck={false}
                  onBlur={(e) => { const v = e.currentTarget.value.trim(); if (v && v !== backend.url) void save({ url: v }); }}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
              }
            />
          )}
          {backend.provider && backend.provider !== 'searxng' && (
            <SetRow
              id="webSearchKey"
              title="API 密钥"
              indent
              control={
                <Field key={String(backend.key_set)} label="API 密钥" type="password" placeholder={backend.key_set ? '已保存' : '粘贴密钥'} disabled={ro} spellCheck={false}
                  onBlur={(e) => { const v = e.currentTarget.value.trim(); if (v) void save({ key: v }); }}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
              }
            />
          )}
        </>
      )}
    </SetSection>
  );
}
