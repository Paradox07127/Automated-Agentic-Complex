// 角色页「语音」: 语音记录 plays fixed lines or the user's own in her voice, 声线 sets her voice on the interface in use (设置 ›
// 服务 › 语音合成) and tunes it; the changes are a draft until 应用 in the foot bar. A voice pack, for the 口型同步接口, is
// imported from 声线 or from the empty pane of a character the service has no voice for.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { previewVoice, put, readBreezeReferences, readBreezeVoice, readCharacterVoice, readVoiceBinding, readVoiceModels, readVoiceReference, seg } from '../../bridge/agentd';
import { bridgeFailure } from '../../domain/errorText';
import { speechGain } from '../../domain/pcm';
import { ttsText, voiceInterface, voiceUnsupported, VOICE_PROVIDERS } from '../../domain/voiceState';
import type { WireCharacterVoice, WireCharacterVoiceSave, WireGsvApiVoice, WireOpenaiVoice, WireVoiceProfile, WireVoiceTuning } from '../../domain/wire';
import type { Toast } from '../../shell/feedback';
import i18next, { tKey } from '../../i18n';
import { useImportState } from '../../features/character/useImportState';
import { FixActions } from '../../features/fix';
import { TroubleLink } from '../../features/help';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn, Empty, ErrBar, Field, Fold, IconBtn, PresetField, SecHead, Select, Skel, Slider, SRow, SRowFoot, SRowFootScope } from '../../ui';
import { DarkRow, FootBar, GameSeg, LoadBar, PowerState, StatusLamp } from '../../ui/game';
import { MODELS_KEY } from '../settings/groups/BreezeModels';
import { BreezeVoice, failText, refsKey, voiceKey } from './BreezeVoice';
import { SaveNote } from './Commit';
import { useAppTheme } from './useAppTheme';
import { Panel } from './Panel';
import { readFail, useCharSettings } from './settings';
import { usePcmPlayer } from './usePcmPlayer';
import { voiceLanguage } from '../../domain/pcm';
import { demo as slot } from './demoSlot';
import { voiceLines } from './voiceLines';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import rowStyles from './SettingRows.module.css';
import styles from './VoicePane.module.css';

type VoiceTab = 'log' | 'cfg';

interface VoicePaneProps {
  character: string;
  toast: Toast;
  /** The tab it opens on; absent opens 语音记录. */
  tab?: VoiceTab;
}


const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
const KEYS = Object.keys(UNSET) as Array<keyof WireVoiceTuning>;

/** The TTS server's registry names the variant, so agentd types it as any string. */
const variant = (v: WireVoiceProfile['variant']) => tKey(`settingsGroups:services.variant.${v}`);

type Param = 'temperature' | 'top_k' | 'sample_steps' | 'cfg_rate';
const PARAMS: Array<{ key: Param; min: number; max: number; step: number }> = [
  { key: 'temperature', min: 0.1, max: 1.5, step: 0.05 },
  { key: 'top_k', min: 1, max: 50, step: 1 },
  { key: 'sample_steps', min: 1, max: 64, step: 1 },
  { key: 'cfg_rate', min: 0, max: 3, step: 0.05 },
];
/** What a GPT-SoVITS /tts server uses when the request leaves a parameter out; steps and guidance differ by service, so they read 服务默认. */
const API_DEFAULTS: Partial<Record<Param, number>> = { temperature: 1, top_k: 15 };
/** The option of a parameter left to the service. */
const serviceDefault = () => [{ value: 'service', label: i18next.t('character:voice.serviceDefault') }];

const API_EMPTY: WireGsvApiVoice = { gpt_weights: '', sovits_weights: '', ref_audio_path: '', prompt_text: '', prompt_lang: 'zh' };
const OPENAI_EMPTY: WireOpenaiVoice = { model: '', voice: '' };
const LANGS: ReadonlyArray<WireGsvApiVoice['prompt_lang']> = ['zh', 'ja'];
const langName = (id: string) => (LANGS.some((l) => l === id) ? i18next.t(`character:voice.lang.${id as WireGsvApiVoice['prompt_lang']}`) : undefined);

/** The keys of `a` whose value differs in `b`. */
const diffs = <T extends object>(a: T, b: T) => (Object.keys(a) as Array<keyof T>).filter((k) => a[k] !== b[k]).length;

/** A preview's or the service's `reason` as the user reads it (the voice test's wording); `apiKey`: the interface's secret is called API Key. */
function voiceFailure(reason: string | null, apiKey = false): string {
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (reason === 'http_401') return i18next.t(apiKey ? 'character:voice.failure.badKey' : 'character:voice.failure.badToken');
  if (status) return i18next.t('character:voice.failure.status', { status });
  const known = ['unreachable', 'bad_stream', 'timeout', 'no_voice', 'no_tts', 'base_not_ready'] as const;
  const code = known.find((k) => k === reason);
  if (code) return i18next.t(`character:voice.failure.${code}`);
  return reason ? (voiceUnsupported(reason) ?? ttsText(reason)) : i18next.t('character:voice.failure.other');
}

/** A built-in engine's reasons when its process stops mid-synthesis; agentd starts it again by itself. */
const ENGINE_BROKE = ['unreachable', 'bad_stream', 'empty_stream'];
const BUILT_IN = ['gsv_cpp', 'breeze_cpp'];

const PACK_FAILURES =['invalid_pack', 'base_mismatch', 'voice_id_mismatch', 'disk_full', 'offline', 'internal_error'] as const;
const packFailure = (reason: string) => {
  const code = PACK_FAILURES.find((k) => k === reason);
  return code ? i18next.t(`character:voice.pack.failure.${code}`) : voiceFailure(reason);
};

/** `voice.importPack` for `character`: `busy` from the panel until it ends, `progress` while the shell reports the upload. */
function usePackImport(character: string, toast: Toast) {
  const qc = useQueryClient();
  const state = useImportState();
  const [asking, setAsking] = useState(false);
  // A pack can bind another voice under the same version, so each import counts.
  const [imported, setImported] = useState(0);
  const fail = (reason: string) => toast(i18next.t('character:voice.pack.failed', { reason: packFailure(reason) }), { severity: 'danger' });
  const run = () => {
    setAsking(true);
    getBridge()
      .voice.importPack({ character })
      .then(
        (r) => {
          setAsking(false);
          if (r.ok) {
            setImported((n) => n + 1);
            void qc.invalidateQueries({ queryKey: ['character', 'voice', character] });
            toast(i18next.t('character:voice.pack.done', { version: r.version }));
          } else if (r.reason !== 'cancelled') fail(r.reason);
        },
        (e: unknown) => {
          setAsking(false);
          fail(bridgeFailure(e).code ?? String(e));
        },
      );
  };
  const progress: ImportState | null = state.running && state.kind === 'voice' ? state : null;
  return { run, busy: asking || progress !== null, progress, imported };
}

type PackImport = ReturnType<typeof usePackImport>;

/** The upload's bar; `tone` for the dark or light rows of 声线, else it follows the app theme. */
const packBar = (pack: PackImport, tone?: 'light' | 'dark') =>
  pack.progress && <LoadBar fraction={pack.progress.fraction} name={pack.progress.title ?? undefined} {...(tone ? { tone } : {})} />;

/** The fixed lines as rows that do nothing: what 语音记录 holds while the voice plug-in is off. */
function IdleLines() {
  const { t } = useTranslation(['character', 'common']);
  return (
    <div className={styles.list} role="list" aria-label={t('common:nav.audioLog')}>
      {voiceLines(voiceLanguage(null)).map((g) => (
        <div key={g.key} className={styles.grp} role="group" aria-label={g.name}>
          <SecHead title={g.name} />
          {g.lines.map((l) => (
            <div key={l.id} className={styles.line} role="listitem" data-line={l.id} title={l.text}>
              <DarkRow kind="voice" mark="missing" title={l.label} sub={l.text} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** 语音 in the detail panel: its two tabs over her voice, read from agentd, on the interface config.json's voiceProvider picks.
 *  `tab=cfg` in the page URL opens on the 声线 tab (Page passes it as `tab`). */
export function VoicePane({ character, toast, tab: opensOn }: VoicePaneProps) {
  const { t } = useTranslation(['character', 'common', 'plugins']);
  const plugins = usePlugins();
  const [tab, setTab] = useState<VoiceTab>(opensOn ?? 'log');
  const key = ['character', 'voice', character];
  const q = useQuery({ queryKey: key, queryFn: () => readCharacterVoice(character), enabled: character !== '' && plugins.voice });
  const settings = useCharSettings().q;
  const provider = settings.data?.saved.voiceProvider;
  const volume = settings.data?.saved.voice_volume;
  const qc = useQueryClient();
  const pack = usePackImport(character, toast);
  // Only the 口型同步接口 takes a voice pack.
  const empty = (title: string) => (
    <>
      <Empty
        size="compact"
        title={title}
        {...(provider !== 'gsv_remote' ? { desc: t('voice.pack.notTaken') } : {})}
        action={
          provider === 'gsv_remote' && (
            <Btn variant="primary" loading={pack.busy} onClick={pack.run}>
              {t('voice.pack.import')}
            </Btn>
          )
        }
      />
      {packBar(pack)}
    </>
  );
  // The GPT-SoVITS 接口 and the OpenAI 兼容接口 speak with the voice named here, not one from her package or a pack.
  const packed = provider === 'gsv_cpp' || provider === 'gsv_remote';
  const body = q.isError ? (
    <ErrBar message={t('voice.readFailed', { error: failText(q.error) })} onRetry={() => void q.refetch()} />
  ) : settings.isError ? (
    <ErrBar message={t('voice.settingsFailed', { error: readFail(settings.error) })} onRetry={() => void settings.refetch()} />
  ) : !q.data || !settings.data ? (
    <Skel rows={8} />
  ) : packed && q.data.service.reason === 'no_voice' ? (
    empty(t('voice.failure.no_voice'))
  ) : provider === 'gsv_remote' && q.data.service.reason == null && q.data.service.profiles.length === 0 ? (
    empty(t('voice.notOnService'))
  ) : (
    <VoiceBody
      key={character}
      character={character}
      voice={q.data}
      provider={typeof provider === 'string' ? provider : ''}
      volume={typeof volume === 'number' ? volume : 1}
      tab={tab}
      toast={toast}
      pack={pack}
      onSaved={(saved) => {
        qc.setQueryData<WireCharacterVoice>(key, (old) => old && { ...old, ...saved });
        // agentd derives her voice and its language from what was saved.
        void qc.invalidateQueries({ queryKey: key });
      }}
    />
  );
  return (
    <Panel
      tabs={[
        { id: 'log', label: t('common:nav.audioLog'), icon: 'icon_profile_voice_2' },
        { id: 'cfg', label: t('common:nav.voiceStyle'), icon: 'icon_setting_voicemanage' },
      ]}
      value={tab} onTab={(id) => setTab(id as VoiceTab)} pane="voice">
      {plugins.voice ? body : (
        <PowerState state="off" mode="page" title={t('plugins:voice')} reason={t('voice.pluginOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'settings', group: 'perm', item: 'plugins.voice' }) }}>
          {tab === 'log' ? <IdleLines /> : null}
        </PowerState>
      )}
    </Panel>
  );
}

interface VoiceBodyProps {
  character: string;
  voice: WireCharacterVoice;
  /** config.json's voiceProvider: gsv_cpp, breeze_cpp, breeze_api, gsv_api, openai_speech or gsv_remote. */
  provider: string;
  /** 设置 › 说话's 语音音量, 0 to 1. */
  volume: number;
  tab: VoiceTab;
  toast: Toast;
  pack: PackImport;
  onSaved: (saved: Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>) => void;
}

type Clip = { pcm: string; rate: number };
/** The newest clips the pane keeps: every fixed line under two tunings, and a few typed ones. */
const CLIPS_KEPT = 16;

function VoiceBody({ character, voice, provider, volume, tab, toast, pack, onSaved }: VoiceBodyProps) {
  const { t } = useTranslation(['character', 'common']);
  const theme = useAppTheme();
  const dev = useDevMode();
  const qc = useQueryClient();
  // Under the voice key, so an import's refresh reads it again.
  const binding = useQuery({ queryKey: ['character', 'voice', character, 'binding'], queryFn: () => readVoiceBinding(character), enabled: provider === 'gsv_remote' });
  // Breeze reads her saved Breeze tuning and her reference clips on the server, so they name a clip and decide whether she can speak.
  const breezeLang = voice.language === 'zh' || voice.language === 'en' ? voice.language : null;
  // Built in or on a Breeze 服务, Breeze speaks from the same clips and tuning.
  const breeze = voiceInterface(provider) === 'breeze';
  const breezeVoice = useQuery({ queryKey: voiceKey(character), queryFn: () => readBreezeVoice(character), enabled: breeze });
  const breezeRefs = useQuery({
    queryKey: refsKey(character, breezeLang ?? 'zh'),
    queryFn: () => readBreezeReferences(character, breezeLang ?? 'zh'),
    enabled: breeze && breezeLang != null,
  });
  // Built-in Breeze speaks with the model 设置 › 语音 made current.
  const breezeModels = useQuery({ queryKey: MODELS_KEY, queryFn: readVoiceModels, enabled: provider === 'breeze_cpp' });
  const player = usePcmPlayer();
  const [draft, setDraft] = useState<WireVoiceTuning | null>(null);
  const [apiDraft, setApiDraft] = useState<WireGsvApiVoice | null>(null);
  const [openaiDraft, setOpenaiDraft] = useState<WireOpenaiVoice | null>(null);
  const [against, setAgainst] = useState<'saved' | 'draft'>('draft');
  const [busy, setBusy] = useState<string | null>(null);
  const [loadingRef, setLoadingRef] = useState(false);
  const [last, setLast] = useState<{ first: number | null; rtf: number | null } | null>(null);
  const [text, setText] = useState('');
  const lineBox = useRef<HTMLInputElement>(null);
  // The line last pressed: its row keeps the yellow frame after it has played.
  const [picked, setPicked] = useState<string | null>(() => slot.voicePicked?.() ?? null);
  const [saving, setSaving] = useState(false);
  const live = useRef(true);
  // Only the newest request plays.
  const asked = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const saved = voice.tuning;
  const cur = draft ?? saved;
  const savedApi = voice.gsv_api ?? API_EMPTY;
  const api = apiDraft ?? savedApi;
  const savedOpenai = voice.openai_speech ?? OPENAI_EMPTY;
  const openai = openaiDraft ?? savedOpenai;
  const tuned = KEYS.filter((k) => cur[k] !== saved[k]).length;
  const changed = tuned + diffs(api, savedApi) + diffs(openai, savedOpenai);
  const listen = tuned > 0 && against === 'draft' ? cur : saved;
  // 响度补偿 is applied on playback, so a clip synthesized under another one is the same clip; another saved voice or pack is not.
  // The Breeze reads that name a clip; undefined while one has not arrived yet.
  const reads = [
    breezeVoice.data && (breezeVoice.data.tuning ?? null),
    !breeze ? null : breezeRefs.data && (breezeRefs.data.find((r) => r.current)?.id ?? null),
    provider !== 'breeze_cpp' ? null : breezeModels.data && (breezeModels.data.current ?? null),
  ];
  const sourceOf = (r: typeof reads) => JSON.stringify([provider, savedApi, savedOpenai, voice.service.profiles.map((x) => x.version), pack.imported, ...r.map((x) => x ?? null)]);
  const source = sourceOf(reads);
  const clipKey = (t: string, src = source) => `${t}\n${src}\n${JSON.stringify({ ...listen, loudness_db: null })}`;
  // A line pressed before a Breeze read arrives is filed under what that read says when its clip comes back.
  const readsNow = useRef(reads);
  useLayoutEffect(() => {
    readsNow.current = reads;
  });
  // Synthesized clips by text and tuning, in the query cache so the pane opened again within a few minutes still has them; an
  // import or a package change invalidates the voice key and so drops them.
  const clipsKey = ['character', 'voice', character, 'clips'];
  const clips =
    useQuery({
      queryKey: clipsKey,
      queryFn: async () => {
        const heard = slot.voiceHeard?.() ?? [];
        const lines = voiceLines(voiceLanguage(voice.language)).flatMap((g) => g.lines).filter((l) => heard.includes(l.id));
        const got = await Promise.all(lines.map((l) => previewVoice({ character, text: l.text, tuning: listen }).then((r) => [clipKey(l.text), r] as const)));
        return Object.fromEntries(got.flatMap(([k, r]) => (r.ok && r.pcm_base64 != null && r.sample_rate != null ? [[k, { pcm: r.pcm_base64, rate: r.sample_rate }]] : [])));
      },
      staleTime: Infinity,
    }).data ?? {};
  // 试听 sounds as she will on the desktop.
  const gain = speechGain(volume, listen.loudness_db);
  const profiles = voice.service.profiles;
  const prof = profiles.find((x) => x.id === (cur.profile ?? '')) ?? profiles[0];
  const set = (patch: Partial<WireVoiceTuning>) => setDraft({ ...cur, ...patch });

  const say = (id: string, line: string) => {
    if (player.at?.id === id) {
      player.stop();
      return;
    }
    player.stop();
    const k = clipKey(line);
    const hit = clips[k];
    if (hit) {
      asked.current++;
      setBusy(null);
      player.play(id, hit.pcm, hit.rate, gain);
      return;
    }
    const n = ++asked.current;
    const mine = () => live.current && n === asked.current;
    const fail = (why: string) => toast(t('voice.previewFailed', { reason: why }), { severity: 'danger' });
    setBusy(id);
    previewVoice({ character, text: line, tuning: listen }).then(
      (r) => {
        if (!mine()) return;
        setBusy(null);
        if (!r.ok || r.pcm_base64 == null || r.sample_rate == null)
          return BUILT_IN.includes(provider) && ENGINE_BROKE.includes(r.reason ?? '') ? toast(t('voice.previewBroke'), { severity: 'danger' }) : fail(voiceFailure(r.reason, provider === 'openai_speech'));
        const clip = { pcm: r.pcm_base64, rate: r.sample_rate };
        const got = clipKey(line, sourceOf(reads.map((x, i) => (x === undefined ? readsNow.current[i] : x))));
        qc.setQueryData<Record<string, Clip>>(clipsKey, (c) => Object.fromEntries([...Object.entries(c ?? {}).filter(([x]) => x !== got), [got, clip]].slice(-CLIPS_KEPT)));
        setLast({ first: r.first_audio_ms, rtf: r.rtf });
        player.play(id, clip.pcm, clip.rate, gain);
      },
      (e: unknown) => {
        if (!mine()) return;
        setBusy(null);
        const code = bridgeFailure(e).code;
        const said = code ? voiceFailure(code, provider === 'openai_speech') : null;
        // For a code it does not know voiceFailure only says 原因未知, where the failed call's own words say more.
        fail(said && said !== i18next.t('domain:voice.result.other') ? said : failText(e));
      },
    );
  };

  const playReference = (ref: string) => {
    if (player.at?.id === 'ref') {
      player.stop();
      return;
    }
    const n = ++asked.current;
    setBusy(null);
    setLoadingRef(true);
    // A line or a save asked for after it drops the clip, but its key waits only for this answer.
    return readVoiceReference(character, prof?.id ?? '', ref).then(
      (r) => {
        if (!live.current) return;
        setLoadingRef(false);
        if (n === asked.current) player.play('ref', r.pcm_base64, r.sample_rate);
      },
      (e: unknown) => {
        if (!live.current) return;
        setLoadingRef(false);
        if (n === asked.current) toast(t('voice.refFailed', { error: failText(e) }), { severity: 'danger' });
      },
    );
  };

  const drop = () => {
    setDraft(null);
    setApiDraft(null);
    setOpenaiDraft(null);
  };
  const apply = () => {
    setSaving(true);
    // What is typed while it saves stays a draft.
    const sent = { draft, apiDraft, openaiDraft };
    // An interface's voice with nothing filled in is none.
    const body: WireCharacterVoiceSave = {
      tuning: cur,
      ...(provider === 'gsv_api' ? { gsv_api: diffs(api, API_EMPTY) ? api : null } : {}),
      ...(provider === 'openai_speech' ? { openai_speech: diffs(openai, OPENAI_EMPTY) ? openai : null } : {}),
    };
    put<Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>>(`/characters/${seg(character)}/voice`, body).then(
      (r) => {
        if (!live.current) return;
        setSaving(false);
        setDraft((d) => (d === sent.draft ? null : d));
        setApiDraft((d) => (d === sent.apiDraft ? null : d));
        setOpenaiDraft((d) => (d === sent.openaiDraft ? null : d));
        // A line asked for before plays the voice saved before.
        asked.current++;
        setBusy(null);
        onSaved(r);
        toast(t('voice.saved'));
      },
      (e: unknown) => {
        if (live.current) setSaving(false);
        toast(t('voice.saveFailed', { error: failText(e) }), { severity: 'danger' });
      },
    );
  };

  // The last synthesis' timing is for tuning a service: developer mode shows it.
  const stat = dev && last != null;
  const custom = text.trim();
  // 试听 with nothing typed puts the cursor in the box.
  const ask = () => (custom ? say('custom', custom) : lineBox.current?.focus());
  const log = (
    <div className={styles.log} data-voice-log="">
      <div className={styles.ask}>
        <Field
          look="capsule"
          label={t('voice.line')}
          placeholder={t('voice.linePlaceholder')}
          value={text}
          maxLength={200}
          inputRef={lineBox}
          onChange={setText}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && custom) say('custom', custom);
          }}
        />
        <Btn size="sm" loading={busy === 'custom'} onClick={ask}>
          {player.at?.id === 'custom' ? t('common:actions.stop') : t('voice.preview')}
        </Btn>
      </div>
      <div className={styles.list} role="list" aria-label={t('common:nav.audioLog')}>
        {voiceLines(voiceLanguage(voice.language)).map((g) => (
          <div key={g.key} className={styles.grp} role="group" aria-label={g.name}>
            <SecHead title={g.name} />
            {g.lines.map((l) => {
              const on = player.at?.id === l.id;
              return (
                // The row cuts a long line to two lines; the whole line shows on hover.
                <div key={l.id} className={styles.line} role="listitem" data-line={l.id} data-playing={on || undefined} title={l.text}>
                  <DarkRow
                    kind="voice"
                    selected={picked === l.id}
                    {...(on ? { lead: <i className={styles.stop} aria-hidden="true" /> } : {})}
                    {...(busy === l.id ? { state: 'busy' as const } : {})}
                    onPress={() => {
                      setPicked(l.id);
                      say(l.id, l.text);
                    }}
                    title={l.label}
                    sub={l.text}
                    {...(clips[clipKey(l.text)] ? { label: t('voice.cached') } : {})}
                  />
                  {on && <i className={styles.prog} style={{ '--p': player.at?.progress ?? 0 } as CSSProperties} aria-hidden="true" />}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className={styles.foot} hidden={tuned === 0 && !stat}>
        {tuned > 0 && (
          <GameSeg
            label={t('voice.against')}
            value={against}
            onChange={(v) => setAgainst(v as 'saved' | 'draft')}
            options={[
              { value: 'saved', label: t('common:status.saved') },
              { value: 'draft', label: t('voice.draft') },
            ]}
          />
        )}
        {stat && last && (
          <span className={styles.stat} role="status">
            {last.first != null && (
              <span>
                <Trans t={t} i18nKey="voice.firstAudio" values={{ seconds: (last.first / 1000).toFixed(2) }} components={{ b: <b /> }} />
              </span>
            )}
            {last.rtf != null && (
              <span>
                RTF <b>{last.rtf.toFixed(2)}</b>
              </span>
            )}
          </span>
        )}
      </div>
    </div>
  );

  const refs = prof?.references ?? [];
  // The tuning is per character, so a reference saved under another voice is not one of these, and speech does not use it.
  const ref = refs.find((r) => r.id === cur.reference_id)?.id ?? prof?.default_reference_id ?? refs[0]?.id ?? '';
  const voiceId = binding.data?.voiceId;
  const version = (profiles.find((x) => x.id === '') ?? profiles[0])?.version;
  // The rows are dark on either theme, as the game's file pages draw them.
  const rowTheme = 'dark';
  const row = (id: string, title: string, desc: string, control: ReactNode, children?: ReactNode) => (
    <SRow id={id} title={title} desc={desc} className={rowStyles.row} control={control} data-nav-target={`set-${id}`}>
      {children}
    </SRow>
  );
  const textRow = (id: string, title: string, desc: string, value: string, onChange: (v: string) => void, placeholder?: string) =>
    row(
      id,
      title,
      desc,
      <span className={styles.input}>
        <Field label={title} value={value} placeholder={placeholder} spellCheck={false} onChange={onChange} />
      </span>,
    );
  const loudness = row(
    'voice_loudness',
    t('voice.loudness'),
    t('voice.loudnessTip'),
    <Slider
      label={t('voice.loudness')}
      min={-12}
      max={12}
      step={0.5}
      defaultValue={0}
      unit="dB"
      digits={1}
      value={cur.loudness_db ?? 0}
      onChange={(v) => {
        const db = Math.round(v * 2) / 2;
        set({ loudness_db: db === 0 ? null : db });
      }}
    />,
  );
  const setParams = PARAMS.filter((x) => cur[x.key] != null).length;
  // 恢复默认, under the fold's rows, sets them back; it can be pressed once one of them is set.
  const resetTuning = (
    <Btn size="sm" disabled={setParams === 0} disabledReason={t('voice.allDefault')} onClick={() => set({ temperature: null, top_k: null, sample_steps: null, cfg_rate: null })}>
      {t('common:actions.resetToDefault')}
    </Btn>
  );
  const advanced = (defaults: Partial<Record<Param, number | null>>) => (
    <Fold label={t('voice.advanced')} summary={t('voice.advancedSummary', { state: setParams > 0 ? t('voice.advancedSet', { count: setParams }) : t('voice.advancedDefault') })}>
      <div className={rowStyles.plate} data-theme={rowTheme}>
        {PARAMS.map((x) => {
          const fallback = defaults[x.key];
          const value = cur[x.key];
          const label = t(`voice.param.${x.key}`);
          return (
            <SRow
              key={x.key}
              id={`voice_${x.key}`}
              title={label}
              desc={t(`voice.paramDesc.${x.key}`)}
              className={rowStyles.row}
              control={
                fallback == null ? (
                  <PresetField
                    label={label}
                    presets={serviceDefault()}
                    value={value ?? 'service'}
                    min={x.min}
                    max={x.max}
                    step={x.step}
                    int={x.step === 1}
                    onChange={(v) => set({ [x.key]: typeof v === 'number' ? v : null })}
                  />
                ) : (
                  <Slider label={label} min={x.min} max={x.max} step={x.step} value={value ?? fallback} onChange={(v) => set({ [x.key]: v })} />
                )
              }
            />
          );
        })}
      </div>
      <span className={styles.reset}>{resetTuning}</span>
    </Fold>
  );

  // Whether she can be read out on the interface in use, by what is saved; a service that does not answer blocks the pane below.
  const unsupported =
    provider === 'gsv_api' ? (savedApi.gpt_weights && savedApi.sovits_weights && savedApi.ref_audio_path ? null : 'unsupported:no_api_voice')
    : provider === 'openai_speech' ? (savedOpenai.voice ? null : 'unsupported:no_openai_voice')
    : breeze ? (voice.language == null ? 'unsupported:no_voice' : !breezeLang ? 'unsupported:language_unsupported' : breezeRefs.data?.length === 0 ? 'unsupported:no_reference' : null)
    : profiles.length === 0 ? (provider === 'gsv_cpp' ? 'unsupported:no_model' : 'unsupported:no_voice')
    : null;
  const name = VOICE_PROVIDERS.find((p) => p.value === provider)?.label ?? '—';
  const referenceRow = row(
    'voice_reference',
    t('voice.reference'),
    t('voice.desc.reference'),
    <span className={styles.ref}>
      <Select
        label={t('voice.reference')}
        value={ref}
        width={280}
        options={refs.map((r) => ({ value: r.id, label: `${r.text.slice(0, 12)} │ ${r.duration_s.toFixed(1)} s` }))}
        onChange={(v) => set({ reference_id: v })}
      />
      <IconBtn
        icon={player.at?.id === 'ref' ? 'stop' : 'play'}
        size="sm"
        label={player.at?.id === 'ref' ? t('voice.stopReference') : t('voice.playReference')}
        disabled={ref === '' || loadingRef}
        disabledReason={ref === '' ? t('voice.noReference') : t('breeze.loading')}
        onClick={() => void playReference(ref)}
      />
    </span>,
  );
  const voices = voice.openai_voices;
  // agentd refuses an OpenAI 兼容接口 voice without a model.
  const noModel = provider === 'openai_speech' && diffs(openai, OPENAI_EMPTY) > 0 && openai.model.trim() === '';
  const section = (title: string, rows: ReactNode) => (
    <>
      <SecHead title={title} />
      <div className={rowStyles.plate} data-theme={rowTheme}>
        {rows}
      </div>
    </>
  );

  const cfg = (
    <div className={styles.cfg} data-voice-cfg="" data-provider={provider}>
      <div className={styles.rows}>
        {section(
          t('voice.sec.sound'),
          <>
            {row(
              'voice_interface',
              t('voice.interface'),
              t('voice.desc.interface'),
              <span className={`${styles.ref} ${styles.iface}`}>
                <span className={styles.pack}>{name}</span>
                <StatusLamp size="sm" wrap state={unsupported ? 'broken' : 'ok'} label={unsupported === 'unsupported:language_unsupported' ? t('breeze.languageShort') : unsupported ? t('voice.unsupported', { reason: voiceUnsupported(unsupported) ?? unsupported }) : t('voice.canSpeak')} />
                <Btn size="sm" go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'svc_tts' })}>
                  {t('voice.toServices')}
                </Btn>
              </span>,
            )}
            {breeze && (
              <div className={styles.engine} data-voice-engine={provider}>
                <BreezeVoice characterId={character} language={voice.language} toast={toast} />
              </div>
            )}
            {provider === 'gsv_cpp' && (
              <>
                {row('voice_model', t('voice.model'), t('voice.desc.model'), <span className={styles.pack}>{prof ? [t('voice.fromPack'), variant(prof.variant), langName(voice.language ?? '')].filter(Boolean).join(' │ ') : '—'}</span>)}
                {referenceRow}
              </>
            )}
            {provider === 'gsv_api' && (
              <>
                {textRow('voice_gpt_weights', t('voice.gptWeights'), t('voice.desc.weights'), api.gpt_weights, (v) => setApiDraft({ ...api, gpt_weights: v }), t('voice.weightsPlaceholder'))}
                {textRow('voice_sovits_weights', t('voice.sovitsWeights'), t('voice.desc.weights'), api.sovits_weights, (v) => setApiDraft({ ...api, sovits_weights: v }), t('voice.weightsPlaceholder'))}
                {textRow('voice_ref_audio_path', t('voice.reference'), t('voice.desc.reference'), api.ref_audio_path, (v) => setApiDraft({ ...api, ref_audio_path: v }), t('voice.wavPlaceholder'))}
                {textRow('voice_prompt_text', t('voice.referenceText'), t('voice.desc.referenceText'), api.prompt_text, (v) => setApiDraft({ ...api, prompt_text: v }))}
                {row(
                  'voice_prompt_lang',
                  t('voice.referenceLang'),
                  t('voice.desc.referenceLang'),
                  <GameSeg label={t('voice.referenceLang')} value={api.prompt_lang} options={LANGS.map((l) => ({ value: l, label: t(`voice.lang.${l}`) }))} onChange={(v) => setApiDraft({ ...api, prompt_lang: v as WireGsvApiVoice['prompt_lang'] })} />,
                )}
              </>
            )}
            {provider === 'openai_speech' && (
              <>
                {row(
                  'voice_openai_model',
                  t('voice.openaiModel'),
                  t('voice.desc.openaiModel'),
                  <span className={styles.input}>
                    <Field label={t('voice.openaiModel')} value={openai.model} placeholder={t('voice.openaiModelPlaceholder')} spellCheck={false} invalid={noModel} error={t('voice.modelNeeded')} onChange={(v) => setOpenaiDraft({ ...openai, model: v })} />
                  </span>,
                )}
                {/* A service that lists no voices still takes one by name. */}
                {voices.length === 0 ? (
                  textRow('voice_openai_voice', t('voice.openaiVoice'), t('voice.desc.openaiVoice'), openai.voice, (v) => setOpenaiDraft({ ...openai, voice: v }), t('voice.openaiVoicePlaceholder'))
                ) : (
                  row(
                    'voice_openai_voice',
                    t('voice.openaiVoice'),
                    t('voice.desc.openaiVoice'),
                    <span className={styles.input}>
                      <Select
                        label={t('voice.openaiVoice')}
                        value={openai.voice}
                        options={[...(voices.includes(openai.voice) ? [] : [{ value: openai.voice, label: openai.voice || '—' }]), ...voices.map((v) => ({ value: v, label: v }))]}
                        onChange={(v) => setOpenaiDraft({ ...openai, voice: v })}
                      />
                    </span>,
                  )
                )}
              </>
            )}
            {provider === 'gsv_remote' && (
              <>
                {row(
                  'voice_pack',
                  t('voice.pack.title'),
                  t('voice.desc.pack'),
                  <span className={styles.ref}>
                    <span className={styles.pack}>{voiceId ? (version ? `${voiceId} │ ${version}` : voiceId) : '—'}</span>
                    <Btn loading={pack.busy} onClick={pack.run}>
                      {t('common:actions.import')}
                    </Btn>
                  </span>,
                  packBar(pack, theme === 'light' ? 'light' : 'dark'),
                )}
                {referenceRow}
              </>
            )}
          </>,
        )}
        {section(
          t('voice.sec.style'),
          <>
            {provider === 'gsv_remote' && (
              <>
                {row(
                  'voice_profile',
                  t('voice.profile'),
                  t('voice.desc.profile'),
                  <GameSeg
                    label={t('voice.profile')}
                    value={prof?.id ?? ''}
                    // The default profile's id is '', which agentd refuses: it is saved as no profile.
                    onChange={(v) => set({ profile: v === '' ? null : v, sample_steps: null, cfg_rate: null })}
                    options={profiles.map((x) => ({
                      value: x.id,
                      label: profiles.filter((y) => y.variant === x.variant).length > 1 ? `${variant(x.variant)} ${x.id || t('voice.defaultProfile')}` : variant(x.variant),
                    }))}
                  />,
                )}
                {row(
                  'voice_postprocess',
                  t('voice.postprocess'),
                  t('voice.desc.postprocess'),
                  <GameSeg
                    label={t('voice.postprocess')}
                    value={cur.postprocess ?? prof?.postprocess ?? 'none'}
                    onChange={(v) => set({ postprocess: v as 'fix' | 'none' })}
                    options={[
                      { value: 'fix', label: t('voice.switchOn') },
                      { value: 'none', label: t('voice.switchOff') },
                    ]}
                  />,
                )}
              </>
            )}
            {loudness}
          </>,
        )}
        {(provider === 'gsv_cpp' || provider === 'gsv_remote') && advanced(prof?.defaults ?? {})}
        {provider === 'gsv_api' && advanced(API_DEFAULTS)}
        {/* The OpenAI 兼容接口 has no 高级参数: its 恢复默认 stays under its rows. */}
        {provider === 'openai_speech' && (
          <span className={styles.reset}>
            <Btn
              size="sm"
              disabled={diffs(openai, OPENAI_EMPTY) === 0 && cur.loudness_db === null}
              disabledReason={t('voice.allDefault')}
              onClick={() => {
                setOpenaiDraft(OPENAI_EMPTY);
                set({ loudness_db: null });
              }}
            >
              {t('common:actions.resetToDefault')}
            </Btn>
          </span>
        )}
      </div>
    </div>
  );

  // 声线 always has its foot bar, for the pointed row's sentence; 语音记录 only while a draft waits for 应用.
  const content = (
    <SRowFootScope>
      <div className={styles.pane} data-voice="">
        {tab === 'log' ? log : cfg}
        {(tab === 'cfg' || changed > 0) && (
          <FootBar
            label={changed > 0 ? t('voice.changes') : t('voice.notes')}
            {...(tab === 'cfg' ? { hint: <SRowFoot /> } : {})}
            actions={
              <>
                {changed > 0 && (
                  <span className={styles.note}>
                    <SaveNote offline={false} n={changed} />
                  </span>
                )}
                <Btn size="sm" disabled={saving || changed === 0} disabledReason={t('voice.noChanges')} onClick={drop}>
                  {t('common:actions.undo')}
                </Btn>
                <Btn size="sm" variant="primary" loading={saving} disabled={changed === 0 || noModel} disabledReason={changed === 0 ? t('voice.noChanges') : t('voice.modelNeeded')} onClick={apply}>
                  {t('common:actions.apply')}
                </Btn>
              </>
            }
          />
        )}
      </div>
    </SRowFootScope>
  );

  const reason = voice.service.reason;
  if (reason == null) return content;
  const why = voiceFailure(reason);
  return (
    <PowerState
      state="unlinked"
      mode="block"
      title={t('voice.synthesis')}
      reason={
        <>
          {why} <TroubleLink entry="no-voice" />
        </>
      }
      more={why === i18next.t('domain:voice.result.other') && <FixActions code={reason} ids={['copy_diagnostics']} />}
      action={{ label: t('voice.toSetup'), onClick: () => navigate({ page: 'settings', group: 'perm', item: 'svc_tts' }) }}>
      {content}
    </PowerState>
  );
}
