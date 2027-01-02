import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, put } from '../../../bridge/agentd';
import type { AgentWebSearchResponse } from '../../../bridge/agentd-routes.generated';
import i18next from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { settled } from '../../../shell/toast';
import { Field, ReadIssue, Select } from '../../../ui';
import { failure } from '../api';
import { cleanApiUrl, pasteCleaned } from '../cleanInput';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { RowSource } from '../RowSource';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { KeyEditor } from './ApiKey';

const APPROVAL_MODES = ['ask', 'auto', 'all'] as const;
const PROVIDERS = [
  { value: 'brave', label: 'Brave' },
  { value: 'tavily', label: 'Tavily' },
  { value: 'exa', label: 'Exa' },
  { value: 'searxng', label: 'SearXNG' },
];

function WebAccessRow() {
  const { t } = useTranslation('settingsGroups');
  const { runtime, model } = useSettings();
  const c = useControls();
  const web = runtime?.wire.web;
  const mode = model.value('webAccess');
  const via = (v: 'kernel' | 'agentd' | null) => (v === 'kernel' ? t('webAccess.viaKernel') : v === 'agentd' ? t('webAccess.searchService') : null);
  const searchVia = via(web?.search_via ?? null);
  const same = mode !== 'off' && runtime?.runtimes.find((r) => r.id === runtime.selected && (r.id === 'codex' || r.id === 'claude'));
  const own = runtime?.selected === 'acp';
  const desc = own ? t('webAccess.engineOwn') : same ? t('webAccess.engineSame', { name: same.name }) : !web || mode === 'off' ? i18next.t('settings:rowDesc.webAccess')
    : web.backend_required ? t('webAccess.noSearch')
    : [searchVia && t('webAccess.searchVia', { via: searchVia }), web.fetch_via && t('webAccess.fetchVia', { via: web.fetch_via === 'kernel' ? t('webAccess.viaKernel') : t('webAccess.builtIn') })].filter(Boolean).join(' │ ');
  return <SetRow id="webAccess" title={labelOf('webAccess')} desc={desc} keepDesc={own || !!same} descTone={web?.backend_required && !own ? 'attention' : undefined} control={c.choice('webAccess')} />;
}

/** The service agentd searches with where the engine has no search of its own. */
function WebSearchRows() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { runtime, ro, model } = useSettings();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const needsService = runtime?.wire.web?.search_via === 'agentd';
  const queryKey = ['settings', 'web-search'];
  const search = useQuery({ queryKey, queryFn: () => get<AgentWebSearchResponse>('/agent/web-search'), enabled: needsService, refetchOnWindowFocus: false });
  const backend = search.data;
  const save = async (body: { provider: string | null } | { url: string }): Promise<void> => {
    setSaving(true);
    try {
      qc.setQueryData(queryKey, await put<AgentWebSearchResponse>('/agent/web-search', body));
      settled(Object.keys(body));
      model.flash('url' in body ? 'webSearchUrl' : 'webSearchProvider');
    } catch (e) {
      model.notify({ message: t('webAccess.saveFailed', { error: failure(e).text }), severity: 'danger', about: Object.keys(body) });
    } finally {
      setSaving(false);
    }
  };
  const name = PROVIDERS.find((o) => o.value === backend?.provider)?.label ?? backend?.provider ?? '';
  const pickProvider = (v: string) => {
    const pick = () => save({ provider: v || null });
    if (!backend?.key_set) return void pick();
    // agentd drops the saved key whenever the service changes, so a switch asks as 移除 does.
    model.ask({
      title: t('apiKey.removeTitle', { name }),
      danger: true,
      alarm: t('apiKey.removeWarning'),
      note: i18next.t('settings:webSearch.switchNote'),
      confirmLabel: t('common:actions.remove'),
      onConfirm: pick,
    });
  };
  return (
    <>
      {needsService && <ReadIssue q={search} what={t('webAccess.searchService')} />}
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
                <Field
                  key={backend.url ?? ''}
                  label={t('webAccess.url')}
                  placeholder="http://127.0.0.1:8888"
                  defaultValue={backend.url ?? ''}
                  disabled={ro || saving}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onPaste={(e) => {
                    const input = e.currentTarget;
                    pasteCleaned(e, input.value, (v) => cleanApiUrl(v, 'searxng'), (v) => { input.value = v; });
                  }}
                  onBlur={(e) => {
                    const v = cleanApiUrl(e.currentTarget.value, 'searxng');
                    e.currentTarget.value = v || (backend.url ?? '');
                    if (v && v !== backend.url) void save({ url: v });
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                />
              }
            />
          )}
          {backend.provider && backend.provider !== 'searxng' && (
            <SetRow
              id="webSearchKey"
              title={t('webAccess.key')}
              desc={i18next.t('settings:rowDesc.webSearchKey')}
              indent
              control={<KeyEditor key={backend.provider} label={t('webAccess.key')} name={name} saved={backend.key_set} locked={ro || saving} offReason={t('shared.cantOperate')} removeNote={i18next.t('settings:webSearch.removeNote')}
                update={async (key) => void qc.setQueryData(queryKey, await put<AgentWebSearchResponse>('/agent/web-search', { key: key ?? '' }))} />}
            />
          )}
        </>
      )}
    </>
  );
}

function ApprovalRow() {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const c = useControls();
  // Pi's own tools join the chat only while 派发任务与定时任务 runs.
  const off = usePlugins().personal_agent || runtime?.selected !== 'pi' ? undefined : t('kernelPi.tasksOff');
  const mode = APPROVAL_MODES.find((m) => m === model.value('approvalMode'));
  const held = runtime?.wire.approval_applied === 'ask';
  const own = runtime?.selected === 'acp';
  const pick = (v: string) => {
    if (v !== 'all') return void model.set('approvalMode', v);
    model.ask({ title: t('act.approval.allTitle'), danger: true, alarm: t('act.approval.allAlarm'), confirmLabel: t('act.approval.allConfirm'), onConfirm: () => void model.set('approvalMode', v) });
  };
  return (
    <SetRow
      id="approvalMode"
      title={labelOf('approvalMode')}
      desc={off ?? (held ? t('act.approval.held') : own ? t('act.approval.engineOwn') : mode && t(`act.approval.desc.${mode}`))}
      keepDesc={held || own}
      descTone={!off && (held || mode === 'all') ? 'attention' : undefined}
      info={t('act.approval.info')}
      disabled={off != null}
      disabledReason={off}
      control={c.choice('approvalMode', APPROVAL_MODES.map((value) => ({ value, label: t(`act.approval.level.${value}`) })), undefined, undefined, undefined, pick)}
    />
  );
}

export function AgentActSection() {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const c = useControls();
  return (
    <SetSection title={i18next.t('settings:sections.act')}>
      <RowSource of="agentd">
        <ApprovalRow />
        <SetRow
          id="k_ask"
          title={labelOf('k_ask')}
          desc={model.value('k_ask') === false ? t('act.ask.descOff') : t('act.ask.descOn')}
          info={t('act.ask.info')}
          control={c.toggle('k_ask', labelOf('k_ask'))}
        />
      </RowSource>
      <RowSource of="native">
        <SetRow id="personaQuestions" title={labelOf('personaQuestions')} desc={t('act.personaQuestions')}
          info={t('act.personaInfo')} control={c.toggle('personaQuestions')} />
        <WebAccessRow />
      </RowSource>
      <RowSource of="agentd">
        <WebSearchRows />
      </RowSource>
    </SetSection>
  );
}
