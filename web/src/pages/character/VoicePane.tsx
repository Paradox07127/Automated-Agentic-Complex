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
import { useAppTheme } from './useAppTheme';
import { SETTLE_MS, useAutosave } from './useAutosave';
import { Panel } from './Panel';
import { readFail, useCharSettings } from './settings';
import { usePcmPlayer } from './usePcmPlayer';
import { voiceLanguage } from '../../domain/pcm';
import { voiceLines } from './voiceLines';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import rowStyles from './SettingRows.module.css';
import styles from './VoicePane.module.css';

type VoiceTab = 'log' | 'cfg';

interface VoicePaneProps {
  character: string;
  toast: Toast;
  tab?: VoiceTab | undefined;
}

const variant = (v: WireVoiceProfile['variant']) => tKey(`settingsGroups:services.variant.${v}`);

type Param = 'temperature' | 'top_k' | 'sample_steps' | 'cfg_rate';
const PARAMS: Array<{ key: Param; min: number; max: number; step: number }> = [
  { key: 'temperature', min: 0.1, max: 1.5, step: 0.05 },
  { key: 'top_k', min: 1, max: 50, step: 1 },
  { key: 'sample_steps', min: 1, max: 64, step: 1 },
  { key: 'cfg_rate', min: 0, max: 3, step: 0.05 },
];
const EMOTIONS = ['happy', 'sad', 'angry', 'surprised', 'afraid', 'shy', 'worried', 'puzzled', 'serious', 'confident', 'sulky', 'disdain', 'hurt', 'sleepy'] as const;
/** Steps and guidance of the built-in engine stay its model's own. */
const paramsOf = (provider: string | undefined) => (provider === 'gsv_cpp' ? PARAMS.slice(0, 2) : PARAMS);
/** What a GPT-SoVITS /tts server uses when the request leaves a parameter out; steps and guidance differ by service, so they read 服务默认. */
const API_DEFAULTS: Partial<Record<Param, number>> = { temperature: 1, top_k: 15 };
const serviceDefault = () => [{ value: 'service', label: i18next.t('character:voice.serviceDefault') }];

const API_EMPTY: WireGsvApiVoice = { gpt_weights: '', sovits_weights: '', ref_audio_path: '', prompt_text: '', prompt_lang: 'zh' };
const OPENAI_EMPTY: WireOpenaiVoice = { model: '', voice: '' };
const LANGS: ReadonlyArray<WireGsvApiVoice['prompt_lang']> = ['zh', 'ja'];
const langName = (id: string) => (LANGS.some((l) => l === id) ? i18next.t(`character:voice.lang.${id as WireGsvApiVoice['prompt_lang']}`) : undefined);

const diffs = <T extends object>(a: T, b: T) => (Object.keys(a) as Array<keyof T>).filter((k) => a[k] !== b[k]).length;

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

const PACK_FAILURES = ['invalid_pack', 'base_mismatch', 'voice_id_mismatch', 'disk_full', 'offline', 'internal_error'] as const;
const packFailure = (reason: string) => {
  const code = PACK_FAILURES.find((k) => k === reason);
  return code ? i18next.t(`character:voice.pack.failure.${code}`) : voiceFailure(reason);
};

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

const packBar = (pack: PackImport, tone?: 'light' | 'dark') =>
  pack.progress && <LoadBar fraction={pack.progress.fraction} name={pack.progress.title ?? undefined} tone={tone} />;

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

export function VoicePane({ character, toast, tab: opensOn }: VoicePaneProps) {
  const { t } = useTranslation(['character', 'common', 'plugins']);
  const plugins = usePlugins();
  const [tab, setTab] = useState<VoiceTab>(opensOn ?? 'log');
  const q = useQuery({ queryKey: ['character', 'voice', character], queryFn: () => readCharacterVoice(character), enabled: character !== '' && plugins.voice });
  const settings = useCharSettings().q;
  const provider = settings.data?.saved.voiceProvider;
  const volume = settings.data?.saved.voice_volume;
  const pack = usePackImport(character, toast);
  // Only the 口型同步接口 takes a voice pack.
  const empty = (title: string) => (
    <>
      <Empty
        size="compact"
        title={title}
        desc={provider !== 'gsv_remote' ? t('voice.pack.notTaken') : undefined}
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
        <PowerState state="off" mode="page" title={t('plugins:voice')} reason={t('voice.pluginOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'features', item: 'plugins.voice' }) }}>
          {tab === 'log' ? <IdleLines /> : null}
        </PowerState>
      )}
    </Panel>
  );
}

interface VoiceBodyProps {
  character: string;
  voice: WireCharacterVoice;
  provider: string;
  /** 设置 › 说话's 语音音量, 0 to 1. */
  volume: number;
  tab: VoiceTab;
  toast: Toast;
  pack: PackImport;
}

type Saved = Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>;
/** agentd refuses an OpenAI 兼容接口 voice without a model. */
const lacksModel = (v: WireOpenaiVoice | null) => v !== null && v.model.trim() === '';

type Clip = { pcm: string; rate: number };
/** The newest clips the pane keeps: every fixed line under two tunings, and a few typed ones. */
const CLIPS_KEPT = 16;

function VoiceBody({ character, voice, provider, volume, tab, toast, pack }: VoiceBodyProps) {
  const { t } = useTranslation(['character', 'common']);
  const theme = useAppTheme();
  const dev = useDevMode();
  const qc = useQueryClient();
  // Under the voice key, so an import's refresh reads it again.
  const binding = useQuery({ queryKey: ['character', 'voice', character, 'binding'], queryFn: () => readVoiceBinding(character), enabled: provider === 'gsv_remote' });
  const breezeLang = voice.language === 'zh' || voice.language === 'en' ? voice.language : null;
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
  /** An OpenAI 兼容接口 voice that still lacks its model: shown, not stored. */
  const [unsent, setUnsent] = useState<WireOpenaiVoice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadingRef, setLoadingRef] = useState(false);
  const [last, setLast] = useState<{ first: number | null; rtf: number | null } | null>(null);
  const [text, setText] = useState('');
  /** The emotion Breeze reads a preview with; calm sends none. */
  const [emotion, setEmotion] = useState<'calm' | (typeof EMOTIONS)[number]>('calm');
  const felt = breeze && emotion !== 'calm' ? emotion : undefined;
  const lineBox = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const live = useRef(true);
  // Only the newest request plays.
  const asked = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);

  const voiceQuery = ['character', 'voice', character];
  const saves = useAutosave<Saved, Saved>(
    { tuning: voice.tuning, gsv_api: voice.gsv_api, openai_speech: unsent ?? voice.openai_speech },
    {
      put: (next) => {
        const incomplete = lacksModel(next.openai_speech);
        setUnsent(incomplete ? next.openai_speech : null);
        const body: WireCharacterVoiceSave = {
          tuning: next.tuning,
          ...(provider === 'gsv_api' ? { gsv_api: next.gsv_api } : {}),
          ...(provider === 'openai_speech' && !incomplete ? { openai_speech: next.openai_speech } : {}),
        };
        return put<Saved>(`/characters/${seg(character)}/voice`, body);
      },
      saved: (r) => {
        // agentd derives her voice and its language from an interface's voice; a read that began before this save would bring the old values back.
        const reread = JSON.stringify([r.gsv_api, r.openai_speech]) !== JSON.stringify([voice.gsv_api, voice.openai_speech]) || qc.isFetching({ queryKey: voiceQuery, exact: true }) > 0;
        qc.setQueryData<WireCharacterVoice>(voiceQuery, (old) => old && { ...old, ...r });
        if (reread) void qc.invalidateQueries({ queryKey: voiceQuery });
      },
      failed: (e) => {
        toast(t('voice.saveFailed', { error: failText(e) }), { severity: 'danger' });
        void qc.invalidateQueries({ queryKey: voiceQuery });
      },
    },
  );
  const { tuning: cur, gsv_api: curApi, openai_speech: curOpenai } = saves.cur;
  const api = curApi ?? API_EMPTY;
  const openai = curOpenai ?? OPENAI_EMPTY;
  const noModel = lacksModel(curOpenai);
  const setVoice = (patch: Partial<Saved>, wait?: number | 'blur') => {
    // A line asked for before the change is in the voice before it.
    asked.current++;
    setBusy(null);
    saves.set(patch, wait);
  };
  const set = (patch: Partial<WireVoiceTuning>, wait?: number) => setVoice({ tuning: { ...cur, ...patch } }, wait);
  // An interface's voice with nothing filled in is none.
  const setApi = (patch: Partial<WireGsvApiVoice>, wait?: 'blur') => {
    const next = { ...api, ...patch };
    setVoice({ gsv_api: diffs(next, API_EMPTY) ? next : null }, wait);
  };
  const setOpenai = (patch: Partial<WireOpenaiVoice>, wait?: 'blur') => {
    const next = { ...openai, ...patch };
    setVoice({ openai_speech: diffs(next, OPENAI_EMPTY) ? next : null }, wait);
  };
  // 响度补偿 is applied on playback, so a clip synthesized under another one is the same clip; another voice or pack is not.
  // The Breeze reads that name a clip; undefined while one has not arrived yet.
  const reads = [
    breezeVoice.data && (breezeVoice.data.tuning ?? null),
    !breeze ? null : breezeRefs.data && (breezeRefs.data.find((r) => r.current)?.id ?? null),
    provider !== 'breeze_cpp' ? null : breezeModels.data && (breezeModels.data.current ?? null),
  ];
  const sourceOf = (r: typeof reads) => JSON.stringify([provider, curApi, noModel ? voice.openai_speech : curOpenai, voice.service.profiles.map((x) => x.version), pack.imported, ...r.map((x) => x ?? null)]);
  const source = sourceOf(reads);
  const clipKey = (t: string, src = source) => `${t}\n${src}\n${JSON.stringify({ ...cur, loudness_db: null, felt })}`;
  // A line pressed before a Breeze read arrives is filed under what that read says when its clip comes back.
  const readsNow = useRef(reads);
  useLayoutEffect(() => {
    readsNow.current = reads;
  });
  // Synthesized clips by text and tuning, in the query cache so the pane opened again within a few minutes still has them; an
  // import or a package change invalidates the voice key and so drops them.
  const clipsKey = ['character', 'voice', character, 'clips'];
  const clips = useQuery({ queryKey: clipsKey, queryFn: (): Record<string, Clip> => ({}), staleTime: Infinity }).data ?? {};
  const gain = speechGain(volume, cur.loudness_db);
  const profiles = voice.service.profiles;
  const prof = profiles.find((x) => x.id === (cur.profile ?? '')) ?? profiles[0];

  const say = (id: string, line: string) => {
    const playing = player.at === id;
    player.stop();
    if (playing) return;
    const hit = clips[clipKey(line)];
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
    // agentd speaks with the interface's voice it has stored; a refused save has told its reason.
    saves.flush().then((ok) => (ok ? previewVoice({ character, text: line, tuning: cur, ...(felt && { emotion: felt }) }) : null)).then(
      (r) => {
        if (!mine()) return;
        setBusy(null);
        if (!r) return;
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
    if (player.at === 'ref') return player.stop();
    const n = ++asked.current;
    setBusy(null);
    setLoadingRef(true);
    // A line asked for or a change made after it drops the clip, but its key waits only for this answer.
    void readVoiceReference(character, prof?.id ?? '', ref).then(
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

  const stat = dev ? last : null;
  const custom = text.trim();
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
        {breeze && (
          <Select
            label={t('voice.emotion')}
            value={emotion}
            width={96}
            options={(['calm', ...EMOTIONS] as const).map((value) => ({ value, label: t(`breeze.emotion.${value}`) }))}
            onChange={(v) => setEmotion(v as typeof emotion)}
          />
        )}
        <Btn size="sm" loading={busy === 'custom'} onClick={ask}>
          {player.at === 'custom' ? t('common:actions.stop') : t('voice.preview')}
        </Btn>
      </div>
      <div className={styles.list} role="list" aria-label={t('common:nav.audioLog')}>
        {voiceLines(voiceLanguage(voice.language)).map((g) => (
          <div key={g.key} className={styles.grp} role="group" aria-label={g.name}>
            <SecHead title={g.name} />
            {g.lines.map((l) => {
              const on = player.at === l.id;
              return (
                <div key={l.id} className={styles.line} role="listitem" data-line={l.id} data-playing={on || undefined} title={l.text}>
                  <DarkRow
                    kind="voice"
                    selected={picked === l.id}
                    lead={on ? <i className={styles.stop} aria-hidden="true" /> : undefined}
                    state={busy === l.id ? 'busy' : undefined}
                    onPress={() => {
                      setPicked(l.id);
                      say(l.id, l.text);
                    }}
                    title={l.label}
                    sub={l.text}
                    label={clips[clipKey(l.text)] ? t('voice.cached') : undefined}
                  />
                  {on && <i ref={player.bar} className={styles.prog} style={{ '--p': 0 } as CSSProperties} aria-hidden="true" />}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {stat && (
        <span className={styles.stat} role="status">
          {stat.first != null && (
            <span>
              <Trans t={t} i18nKey="voice.firstAudio" values={{ seconds: (stat.first / 1000).toFixed(2) }} components={{ b: <b /> }} />
            </span>
          )}
          {stat.rtf != null && (
            <span>
              RTF <b>{stat.rtf.toFixed(2)}</b>
            </span>
          )}
        </span>
      )}
    </div>
  );

  const refs = prof?.references ?? [];
  // The tuning is per character, so a reference saved under another voice is not one of these, and speech does not use it.
  const ref = refs.find((r) => r.id === cur.reference_id)?.id ?? prof?.default_reference_id ?? refs[0]?.id ?? '';
  const voiceId = binding.data?.voiceId;
  const version = (profiles.find((x) => x.id === '') ?? profiles[0])?.version;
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
        <Field label={title} value={value} placeholder={placeholder} spellCheck={false} onChange={onChange} onBlur={() => void saves.flush()} />
      </span>,
    );
  const apiRow = (key: 'gpt_weights' | 'sovits_weights' | 'ref_audio_path' | 'prompt_text', title: string, desc: string, placeholder?: string) =>
    textRow(`voice_${key}`, title, desc, api[key], (v) => setApi({ [key]: v }, 'blur'), placeholder);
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
        set({ loudness_db: db === 0 ? null : db }, SETTLE_MS);
      }}
    />,
  );
  const params = paramsOf(provider);
  const setParams = params.filter((x) => cur[x.key] != null).length;
  const resetBtn = (atDefault: boolean, onClick: () => void) => (
    <Btn size="sm" disabled={atDefault} disabledReason={t('voice.allDefault')} onClick={onClick}>
      {t('common:actions.resetToDefault')}
    </Btn>
  );
  // Breeze's own block has its 恢复默认.
  const soundReset =
    provider === 'gsv_api' ? resetBtn(curApi === null, () => setVoice({ gsv_api: null }))
    : provider === 'openai_speech' ? resetBtn(curOpenai === null, () => setVoice({ openai_speech: null }))
    : breeze ? undefined
    : resetBtn(cur.reference_id === null, () => set({ reference_id: null }));
  // Steps and guidance belong to the profile they were set for.
  const styleKeys: Array<keyof WireVoiceTuning> =
    provider !== 'gsv_remote' ? ['loudness_db'] : ['loudness_db', 'postprocess', 'profile', ...(cur.profile === null ? [] : (['sample_steps', 'cfg_rate'] as const))];
  const advanced = (defaults: Partial<Record<Param, number | null>>) => (
    <Fold label={t('voice.advanced')} summary={t('voice.advancedSummary', { state: setParams > 0 ? t('voice.advancedSet', { count: setParams }) : t('voice.advancedDefault') })}>
      <div className={rowStyles.plate} data-theme="dark">
        {params.map((x) => {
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
                    onChange={(v) => {
                      if (typeof v === 'number') set({ [x.key]: v }, SETTLE_MS);
                      else if (v === 'service') set({ [x.key]: null });
                    }}
                  />
                ) : (
                  <Slider label={label} min={x.min} max={x.max} step={x.step} value={value ?? fallback} onChange={(v) => set({ [x.key]: v }, SETTLE_MS)} />
                )
              }
            />
          );
        })}
      </div>
      <span className={styles.reset}>{resetBtn(setParams === 0, () => set(Object.fromEntries(params.map((x) => [x.key, null]))))}</span>
    </Fold>
  );

  // Whether she can be read out on the interface in use, by what is saved; a service that does not answer blocks the pane below.
  const unsupported =
    provider === 'gsv_api' ? (voice.gsv_api?.gpt_weights && voice.gsv_api.sovits_weights && voice.gsv_api.ref_audio_path ? null : 'unsupported:no_api_voice')
    : provider === 'openai_speech' ? (voice.openai_speech?.voice ? null : 'unsupported:no_openai_voice')
    : breeze ? (voice.language == null ? 'unsupported:no_voice' : !breezeLang ? 'unsupported:language_unsupported' : breezeRefs.data?.length === 0 ? 'unsupported:no_reference' : null)
    : profiles.length === 0 ? (provider === 'gsv_cpp' ? 'unsupported:no_reference' : 'unsupported:no_voice')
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
        icon={player.at === 'ref' ? 'stop' : 'play'}
        size="sm"
        label={player.at === 'ref' ? t('voice.stopReference') : t('voice.playReference')}
        disabled={ref === '' || loadingRef}
        disabledReason={ref === '' ? t('voice.noReference') : t('breeze.loading')}
        onClick={() => playReference(ref)}
      />
    </span>,
  );
  const voices = voice.openai_voices;
  const section = (title: string, rows: ReactNode, reset?: ReactNode) => (
    <>
      <SecHead title={title} right={reset} />
      <div className={rowStyles.plate} data-theme="dark">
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
                <Btn size="sm" go onClick={() => navigate({ page: 'features', item: 'svc_tts' })}>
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
                {row('voice_model', t('voice.model'), t('voice.desc.model'), <span className={styles.pack}>{prof ? [t('voice.fromPack'), langName(voice.language ?? '')].filter(Boolean).join(' │ ') : '—'}</span>)}
                {referenceRow}
              </>
            )}
            {provider === 'gsv_api' && (
              <>
                {apiRow('gpt_weights', t('voice.gptWeights'), t('voice.desc.weights'), t('voice.weightsPlaceholder'))}
                {apiRow('sovits_weights', t('voice.sovitsWeights'), t('voice.desc.weights'), t('voice.weightsPlaceholder'))}
                {apiRow('ref_audio_path', t('voice.reference'), t('voice.desc.reference'), t('voice.wavPlaceholder'))}
                {apiRow('prompt_text', t('voice.referenceText'), t('voice.desc.referenceText'))}
                {row(
                  'voice_prompt_lang',
                  t('voice.referenceLang'),
                  t('voice.desc.referenceLang'),
                  <GameSeg label={t('voice.referenceLang')} value={api.prompt_lang} options={LANGS.map((l) => ({ value: l, label: t(`voice.lang.${l}`) }))} onChange={(v) => setApi({ prompt_lang: v as WireGsvApiVoice['prompt_lang'] })} />,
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
                    <Field label={t('voice.openaiModel')} value={openai.model} placeholder={t('voice.openaiModelPlaceholder')} spellCheck={false} invalid={noModel} error={t('voice.modelNeeded')} onChange={(v) => setOpenai({ model: v }, 'blur')} onBlur={() => void saves.flush()} />
                  </span>,
                )}
                {voices.length === 0 ? (
                  textRow('voice_openai_voice', t('voice.openaiVoice'), t('voice.desc.openaiVoice'), openai.voice, (v) => setOpenai({ voice: v }, 'blur'), t('voice.openaiVoicePlaceholder'))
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
                        onChange={(v) => setOpenai({ voice: v })}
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
          soundReset,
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
          resetBtn(styleKeys.every((k) => cur[k] === null), () => set(Object.fromEntries(styleKeys.map((k) => [k, null])))),
        )}
        {(provider === 'gsv_cpp' || provider === 'gsv_remote') && advanced(prof?.defaults ?? {})}
        {provider === 'gsv_api' && advanced(API_DEFAULTS)}
      </div>
    </div>
  );

  const content = (
    <SRowFootScope>
      <div className={styles.pane} data-voice="">
        {tab === 'log' ? log : cfg}
        {tab === 'cfg' && <FootBar label={t('voice.notes')} hint={<SRowFoot />} />}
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
      action={{ label: t('voice.toSetup'), onClick: () => navigate({ page: 'features', item: 'svc_tts' }) }}>
      {content}
    </PowerState>
  );
}
