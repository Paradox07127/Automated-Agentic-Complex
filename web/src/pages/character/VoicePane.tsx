// 角色页「声线」: 语音记录 plays fixed lines or the user's own in her voice, 声线 sets her voice on the interface in use (设置 ›
// 服务 › 语音合成) and tunes it; the changes are a draft until 应用. A voice pack, for the 口型同步接口, is imported from 声线 or
// from the empty pane of a character the service has no voice for.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type ImportState } from '../../bridge';
import { previewVoice, readCharacterVoice, readVoiceBinding, readVoiceReference, saveCharacterVoice } from '../../bridge/agentd';
import { voiceUnsupported, VOICE_PROVIDERS } from '../../domain/voiceState';
import type { WireCharacterVoice, WireCharacterVoiceSave, WireGsvApiVoice, WireOpenaiVoice, WireVoiceProfile, WireVoiceTuning } from '../../domain/wire';
import type { Toast } from '../../features/character/feedback';
import { useImportState } from '../../features/character/useImportState';
import { navigate } from '../../shell/nav';
import { Btn, Empty, ErrBar, Field, Fold, IconBtn, PresetField, SecHead, Select, Skel, Slider, SRow, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar, PowerState, StatusLamp, type GameTab } from '../../ui/game';
import { SaveNote } from './Commit';
import { useAppTheme } from './CharacterSettings';
import { Panel } from './Panel';
import { readFail, useCharSettings } from './settings';
import { voiceLanguage, voiceLines } from './voiceLines';
import rowStyles from './SettingRows.module.css';
import styles from './VoicePane.module.css';

export interface VoicePaneProps {
  character: string;
  toast: Toast;
}

type VoiceTab = 'log' | 'cfg';

const TABS: GameTab[] = [
  { id: 'log', label: '语音记录', icon: 'play' },
  { id: 'cfg', label: '声线', icon: 'tune' },
];

const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
const KEYS = Object.keys(UNSET) as Array<keyof WireVoiceTuning>;

const VARIANT: Record<WireVoiceProfile['variant'], string> = { v5turbo: '快速 turbo', v5dev: '细腻 dev' };

type Param = 'temperature' | 'top_k' | 'sample_steps' | 'cfg_rate';
const PARAMS: Array<{ key: Param; label: string; min: number; max: number; step: number }> = [
  { key: 'temperature', label: '随机性', min: 0.1, max: 1.5, step: 0.05 },
  { key: 'top_k', label: '候选数', min: 1, max: 50, step: 1 },
  { key: 'sample_steps', label: '采样步数', min: 1, max: 64, step: 1 },
  { key: 'cfg_rate', label: '引导强度', min: 0, max: 3, step: 0.05 },
];
/** What a GPT-SoVITS /tts server uses when the request leaves a parameter out; steps and guidance differ by service, so they read 服务默认. */
const API_DEFAULTS: Partial<Record<Param, number>> = { temperature: 1, top_k: 15 };
/** The option of a parameter left to the service. */
const SERVICE_DEFAULT = [{ value: 'service', label: '服务默认' }];

const API_EMPTY: WireGsvApiVoice = { gpt_weights: '', sovits_weights: '', ref_audio_path: '', prompt_text: '', prompt_lang: 'zh' };
const OPENAI_EMPTY: WireOpenaiVoice = { model: '', voice: '' };
const LANGS: Array<{ value: WireGsvApiVoice['prompt_lang']; label: string }> = [
  { value: 'zh', label: '中文' },
  { value: 'ja', label: '日文' },
];
const LANG_NAME: Readonly<Record<string, string>> = Object.fromEntries(LANGS.map((l) => [l.value, l.label]));

/** The keys of `a` whose value differs in `b`. */
const diffs = <T extends object>(a: T, b: T) => (Object.keys(a) as Array<keyof T>).filter((k) => a[k] !== b[k]).length;

/** A preview's or the service's `reason` as the user reads it (the voice test's wording). */
export function voiceFailure(reason: string | null): string {
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (reason === 'http_401') return '令牌无效';
  if (status) return `服务返回状态码 ${status}`;
  const text: Record<string, string> = { unreachable: '无法连接', bad_stream: '返回值非有效语音流', timeout: '请求超时', no_voice: '当前角色没有声线', no_tts: '语音合成未启用' };
  return text[reason ?? ''] ?? '试听未通过';
}

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code ?? null;

const PACK_FAILURE: Record<string, string> = {
  invalid_pack: '声线包无效',
  base_mismatch: '口型同步接口的服务缺少这个声线需要的底模',
  voice_id_mismatch: '声线包与上传目标不符',
  disk_full: '口型同步接口的服务磁盘空间不足',
  offline: '后台服务未运行',
  internal_error: '后台服务回复异常',
};

/** `voice.importPack` for `character`: `busy` from the panel until it ends, `progress` while the shell reports the upload. */
function usePackImport(character: string, toast: Toast) {
  const qc = useQueryClient();
  const state = useImportState();
  const [asking, setAsking] = useState(false);
  const fail = (reason: string) => toast(`导入声线包失败：${PACK_FAILURE[reason] ?? voiceFailure(reason)}`, { severity: 'danger' });
  const run = () => {
    setAsking(true);
    getBridge()
      .voice.importPack({ character })
      .then(
        (r) => {
          setAsking(false);
          if (r.ok) {
            void qc.invalidateQueries({ queryKey: ['character', 'voice', character] });
            toast(`已导入声线包 ${r.version}`);
          } else if (r.reason !== 'cancelled') fail(r.reason);
        },
        (e: unknown) => {
          setAsking(false);
          fail(codeOf(e) ?? String(e));
        },
      );
  };
  const progress: ImportState | null = state.running && state.kind === 'voice' ? state : null;
  return { run, busy: asking || progress !== null, progress };
}

type PackImport = ReturnType<typeof usePackImport>;

/** The upload's bar; `tone` for the dark or light rows of 声线, else it follows the app theme. */
const packBar = (pack: PackImport, tone?: 'light' | 'dark') =>
  pack.progress && <LoadBar fraction={pack.progress.fraction} name={pack.progress.title ?? undefined} {...(tone ? { tone } : {})} />;

/** Base64 s16le mono as a float AudioBuffer. */
function toBuffer(audio: BaseAudioContext, pcm: string, rate: number): AudioBuffer {
  const bin = atob(pcm);
  const n = bin.length >> 1;
  const buf = audio.createBuffer(1, n, rate);
  const out = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
  }
  return buf;
}

/** The desktop's speaker gain (agentd's speech.begin `gain`): 语音音量 times 响度补偿 as an amplitude factor, within 0 to 4. */
const speechGain = (volume: number, loudnessDb: number | null) => Math.min(4, Math.max(0, volume * 10 ** ((loudnessDb ?? 0) / 20)));

/** One clip at a time through Web Audio, at `gain`; `at` is the playing clip's id and how far it is. */
function usePcmPlayer() {
  const ctx = useRef<AudioContext | null>(null);
  const now = useRef<{ src: AudioBufferSourceNode; frame: number } | null>(null);
  const [at, setAt] = useState<{ id: string; progress: number } | null>(null);
  const stop = useCallback(() => {
    const n = now.current;
    if (!n) return;
    now.current = null;
    cancelAnimationFrame(n.frame);
    n.src.onended = null;
    n.src.stop();
    setAt(null);
  }, []);
  const play = useCallback(
    (id: string, pcm: string, rate: number, gain = 1) => {
      stop();
      const audio = (ctx.current ??= new AudioContext());
      if (audio.state === 'suspended') void audio.resume();
      const src = audio.createBufferSource();
      const buf = toBuffer(audio, pcm, rate);
      src.buffer = buf;
      const amp = audio.createGain();
      amp.gain.value = gain;
      src.connect(amp);
      amp.connect(audio.destination);
      const mine = { src, frame: 0 };
      const t0 = audio.currentTime;
      const tick = () => {
        if (now.current !== mine) return;
        setAt({ id, progress: Math.min(1, (audio.currentTime - t0) / buf.duration) });
        mine.frame = requestAnimationFrame(tick);
      };
      src.onended = () => {
        if (now.current !== mine) return;
        cancelAnimationFrame(mine.frame);
        now.current = null;
        setAt(null);
      };
      now.current = mine;
      src.start();
      setAt({ id, progress: 0 });
      mine.frame = requestAnimationFrame(tick);
    },
    [stop],
  );
  useEffect(
    () => () => {
      stop();
      void ctx.current?.close();
      ctx.current = null;
    },
    [stop],
  );
  return { at, play, stop };
}

/** 声线 in the detail panel: its two tabs over her voice, read from agentd, on the interface config.json's voiceProvider picks.
 *  `tab=cfg` in the page URL opens on 声线. */
export function VoicePane({ character, toast }: VoicePaneProps) {
  const [tab, setTab] = useState<VoiceTab>(() => (new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('tab') === 'cfg' ? 'cfg' : 'log'));
  const key = ['character', 'voice', character];
  const q = useQuery({ queryKey: key, queryFn: () => readCharacterVoice(character), enabled: character !== '' });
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
        action={
          provider === 'gsv_remote' && (
            <Btn variant="primary" loading={pack.busy} onClick={pack.run}>
              导入声线包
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
    <ErrBar message={`读取声线失败：${q.error instanceof Error ? q.error.message : String(q.error)}`} onRetry={() => void q.refetch()} />
  ) : settings.isError ? (
    <ErrBar message={`读取设置失败：${readFail(settings.error)}`} onRetry={() => void settings.refetch()} />
  ) : !q.data || !settings.data ? (
    <Skel rows={8} />
  ) : packed && q.data.service.reason === 'no_voice' ? (
    empty('当前角色没有声线')
  ) : provider === 'gsv_remote' && q.data.service.reason == null && q.data.service.profiles.length === 0 ? (
    empty('口型同步接口上没有这个声线')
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
    <Panel tabs={TABS} value={tab} onTab={(id) => setTab(id as VoiceTab)} pane="voice">
      {body}
    </Panel>
  );
}

interface VoiceBodyProps {
  character: string;
  voice: WireCharacterVoice;
  /** config.json's voiceProvider: gsv_cpp, gsv_api, openai_speech or gsv_remote. */
  provider: string;
  /** 设置 › 说话's 语音音量, 0 to 1. */
  volume: number;
  tab: VoiceTab;
  toast: Toast;
  pack: PackImport;
  onSaved: (saved: Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>) => void;
}

type Clip = { pcm: string; rate: number; seconds: number };

function VoiceBody({ character, voice, provider, volume, tab, toast, pack, onSaved }: VoiceBodyProps) {
  const theme = useAppTheme();
  // Under the voice key, so an import's refresh reads it again.
  const binding = useQuery({ queryKey: ['character', 'voice', character, 'binding'], queryFn: () => readVoiceBinding(character), enabled: provider === 'gsv_remote' });
  const player = usePcmPlayer();
  const [draft, setDraft] = useState<WireVoiceTuning | null>(null);
  const [apiDraft, setApiDraft] = useState<WireGsvApiVoice | null>(null);
  const [openaiDraft, setOpenaiDraft] = useState<WireOpenaiVoice | null>(null);
  const [against, setAgainst] = useState<'saved' | 'draft'>('draft');
  // Synthesized clips by text and tuning; they go with the pane.
  const [clips, setClips] = useState<Record<string, Clip>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [last, setLast] = useState<{ first: number | null; rtf: number | null } | null>(null);
  const [text, setText] = useState('');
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
  const source = JSON.stringify([provider, savedApi, savedOpenai, voice.service.profiles.map((x) => x.version)]);
  const clipKey = (t: string) => `${t}\n${source}\n${JSON.stringify({ ...listen, loudness_db: null })}`;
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
      player.play(id, hit.pcm, hit.rate, gain);
      return;
    }
    const n = ++asked.current;
    const mine = () => live.current && n === asked.current;
    const fail = (why: string) => toast(`试听未完成：${why}`, { severity: 'danger' });
    setBusy(id);
    previewVoice({ character, text: line, tuning: listen }).then(
      (r) => {
        if (!mine()) return;
        setBusy(null);
        if (!r.ok || r.pcm_base64 == null || r.sample_rate == null) return fail(voiceFailure(r.reason));
        const clip = { pcm: r.pcm_base64, rate: r.sample_rate, seconds: (r.audio_ms ?? 0) / 1000 };
        setClips((c) => ({ ...c, [k]: clip }));
        setLast({ first: r.first_audio_ms, rtf: r.rtf });
        player.play(id, clip.pcm, clip.rate, gain);
      },
      (e: unknown) => {
        if (!mine()) return;
        setBusy(null);
        fail(codeOf(e) ? voiceFailure(codeOf(e)) : String(e));
      },
    );
  };

  const playReference = (ref: string) =>
    readVoiceReference(character, prof?.id ?? '', ref).then(
      (r) => live.current && player.play('ref', r.pcm_base64, r.sample_rate),
      (e: unknown) => toast(`未能播放参考音频：${e instanceof Error ? e.message : String(e)}`, { severity: 'danger' }),
    );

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
    saveCharacterVoice(character, body).then(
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
        toast('已保存声线');
      },
      (e: unknown) => {
        if (live.current) setSaving(false);
        toast(`未能保存声线：${e instanceof Error ? e.message : String(e)}`, { severity: 'danger' });
      },
    );
  };

  const custom = text.trim();
  const log = (
    <div className={styles.log} data-voice-log="">
      <div className={styles.ask}>
        <Field
          label="试听台词"
          placeholder="输入一句台词试听"
          value={text}
          maxLength={200}
          onChange={setText}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && custom) say('custom', custom);
          }}
        />
        <Btn variant="primary" disabled={!custom} disabledReason="请先输入台词" loading={busy === 'custom'} onClick={() => say('custom', custom)}>
          {player.at?.id === 'custom' ? '停止' : '试听'}
        </Btn>
      </div>
      <div className={styles.list} role="list" aria-label="语音记录">
        {voiceLines(voiceLanguage(voice.language)).map((g) => (
          <div key={g.key} className={styles.grp} role="group" aria-label={g.name}>
            <SecHead title={g.name} />
            {g.lines.map((l) => {
              const clip = clips[clipKey(l.text)];
              const on = player.at?.id === l.id;
              return (
                <div key={l.id} className={styles.line} data-theme="dark" role="listitem" data-line={l.id} data-playing={on || undefined}>
                  <DarkRow
                    selected={on}
                    {...(on ? { lead: <i className={styles.stop} aria-hidden="true" /> } : {})}
                    {...(busy === l.id ? { state: 'busy' as const } : {})}
                    onPress={() => say(l.id, l.text)}
                    title={
                      <span className={styles.cells}>
                        <span className={styles.lb}>{l.label}</span>
                        <span className={styles.tx}>{l.text}</span>
                        <i className={styles.bc} aria-hidden="true" />
                        <span className={styles.du}>
                          {clip ? (
                            <>
                              <i className={styles.cached} role="img" aria-label="已缓存" title="已缓存" />
                              {clip.seconds.toFixed(1)} s
                            </>
                          ) : (
                            '—'
                          )}
                        </span>
                      </span>
                    }
                  />
                  {on && <i className={styles.prog} style={{ '--p': player.at?.progress ?? 0 } as CSSProperties} aria-hidden="true" />}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className={styles.foot}>
        {tuned > 0 && (
          <GameSeg
            label="试听使用"
            value={against}
            onChange={(v) => setAgainst(v as 'saved' | 'draft')}
            options={[
              { value: 'saved', label: '已保存' },
              { value: 'draft', label: '改动后' },
            ]}
          />
        )}
        {last && (
          <span className={styles.stat} role="status">
            {last.first != null && (
              <span>
                首音 <b>{(last.first / 1000).toFixed(2)} s</b>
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
  const ref = cur.reference_id ?? prof?.default_reference_id ?? refs[0]?.id ?? '';
  const voiceId = binding.data?.voiceId;
  const version = (profiles.find((x) => x.id === '') ?? profiles[0])?.version;
  const row = (id: string, title: string, control: ReactNode, children?: ReactNode) => (
    <SRow id={id} title={title} className={rowStyles.row} control={control}>
      {children}
    </SRow>
  );
  const textRow = (id: string, title: string, value: string, onChange: (v: string) => void, placeholder?: string) =>
    row(
      id,
      title,
      <span className={styles.input}>
        <Field label={title} value={value} placeholder={placeholder} spellCheck={false} onChange={onChange} />
      </span>,
    );
  const loudness = (
    <SRow
      id="voice_loudness"
      title="响度补偿"
      tip="这个角色的声线偏响或偏轻时调整，让各角色音量一致"
      className={rowStyles.row}
      control={
        <Slider
          label="响度补偿"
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
        />
      }
    />
  );
  // 响度补偿 sits above 高级参数, not in it.
  const params = (defaults: Partial<Record<Param, number | null>>) => (
    <>
      {loudness}
      <Fold variant="head" label="高级参数">
        {PARAMS.map((x) => {
          const fallback = defaults[x.key];
          const value = cur[x.key];
          return (
            <SRow
              key={x.key}
              id={`voice_${x.key}`}
              title={x.label}
              indent
              className={rowStyles.row}
              control={
                fallback == null ? (
                  // Remounted when it turns set or unset, so its 自定义 does not outlive 撤销 or 恢复默认.
                  <PresetField
                    key={value == null ? 'unset' : 'set'}
                    label={x.label}
                    presets={SERVICE_DEFAULT}
                    value={value ?? 'service'}
                    min={x.min}
                    max={x.max}
                    step={x.step}
                    int={x.step === 1}
                    onChange={(v) => set({ [x.key]: typeof v === 'number' ? v : null })}
                  />
                ) : (
                  <Slider label={x.label} min={x.min} max={x.max} step={x.step} value={value ?? fallback} onChange={(v) => set({ [x.key]: v })} />
                )
              }
            />
          );
        })}
      </Fold>
    </>
  );

  // Whether she can be read out on the interface in use, by what is saved; a service that does not answer blocks the pane below.
  const unsupported =
    provider === 'gsv_api' ? (savedApi.gpt_weights && savedApi.sovits_weights && savedApi.ref_audio_path ? null : 'unsupported:no_api_voice')
    : provider === 'openai_speech' ? (savedOpenai.voice ? null : 'unsupported:no_openai_voice')
    : profiles.length === 0 ? (provider === 'gsv_cpp' ? 'unsupported:no_model' : 'unsupported:no_voice')
    : null;
  const name = VOICE_PROVIDERS.find((p) => p.value === provider)?.label ?? '—';
  // The package's reference in her language: one per language, its id the language.
  const pkgRef = refs.find((r) => r.id === voice.language) ?? refs[0];
  const langs = refs.map((r) => LANG_NAME[r.id]).filter(Boolean).join('、');
  const voices = voice.openai_voices ?? [];
  // agentd refuses an OpenAI 兼容接口 voice without a model.
  const noModel = provider === 'openai_speech' && diffs(openai, OPENAI_EMPTY) > 0 && openai.model.trim() === '';

  const cfg = (
    <div className={styles.cfg} data-voice-cfg="" data-provider={provider}>
      <div className={styles.rows} data-theme={theme ?? 'dark'}>
        <SRow
          id="voice_interface"
          title="接口"
          className={rowStyles.row}
          control={
            <span className={styles.ref}>
              <span className={styles.pack}>{name}</span>
              <Btn go onClick={() => navigate({ page: 'settings', group: 'services', item: 'svc_tts' })}>
                前往服务
              </Btn>
            </span>
          }
        >
          <StatusLamp size="sm" state={unsupported ? 'broken' : 'ok'} label={unsupported ? `不支持：${voiceUnsupported(unsupported) ?? unsupported}` : '能念'} />
        </SRow>
        {provider === 'gsv_cpp' && (
          <>
            {row('voice_model', '声音模型', <span className={styles.pack}>{prof ? ['角色包自带', VARIANT[prof.variant], langs].filter(Boolean).join(' │ ') : '—'}</span>)}
            {row(
              'voice_reference',
              '参考音频',
              <span className={styles.ref}>
                <span className={styles.text} title={pkgRef?.text}>
                  {pkgRef?.text ?? '—'}
                </span>
                <IconBtn icon="play" size="sm" label="播放参考音频" disabled={!pkgRef} onClick={() => pkgRef && void playReference(pkgRef.id)} />
              </span>,
            )}
            {params(prof?.defaults ?? {})}
          </>
        )}
        {provider === 'gsv_api' && (
          <>
            {textRow('voice_gpt_weights', 'GPT 权重', api.gpt_weights, (v) => setApiDraft({ ...api, gpt_weights: v }), '服务器上的文件路径，或 gsv.cpp/MLX 的声线名')}
            {textRow('voice_sovits_weights', 'SoVITS 权重', api.sovits_weights, (v) => setApiDraft({ ...api, sovits_weights: v }), '服务器上的文件路径，或 gsv.cpp/MLX 的声线名')}
            {textRow('voice_ref_audio_path', '参考音频', api.ref_audio_path, (v) => setApiDraft({ ...api, ref_audio_path: v }), '服务器上的 wav 路径')}
            {textRow('voice_prompt_text', '参考文本', api.prompt_text, (v) => setApiDraft({ ...api, prompt_text: v }))}
            {row(
              'voice_prompt_lang',
              '参考音语言',
              <GameSeg variant="setting" label="参考音语言" value={api.prompt_lang} options={LANGS} onChange={(v) => setApiDraft({ ...api, prompt_lang: v as WireGsvApiVoice['prompt_lang'] })} />,
            )}
            {params(API_DEFAULTS)}
          </>
        )}
        {provider === 'openai_speech' && (
          <>
            {row(
              'voice_openai_model',
              '模型',
              <span className={styles.input}>
                <Field label="模型" value={openai.model} spellCheck={false} invalid={noModel} error="请填写模型名称" onChange={(v) => setOpenaiDraft({ ...openai, model: v })} />
              </span>,
            )}
            {/* A service that lists no voices still takes one by name. */}
            {voices.length === 0 ? (
              textRow('voice_openai_voice', '音色', openai.voice, (v) => setOpenaiDraft({ ...openai, voice: v }), '服务支持的音色名')
            ) : (
              row(
                'voice_openai_voice',
                '音色',
                <span className={styles.input}>
                  <Select
                    label="音色"
                    value={openai.voice}
                    options={[...(voices.includes(openai.voice) ? [] : [{ value: openai.voice, label: openai.voice || '—' }]), ...voices.map((v) => ({ value: v, label: v }))]}
                    onChange={(v) => setOpenaiDraft({ ...openai, voice: v })}
                  />
                </span>,
              )
            )}
            {loudness}
          </>
        )}
        {provider === 'gsv_remote' && (
          <>
            {row(
              'voice_pack',
              '声线包',
              <span className={styles.ref}>
                <span className={styles.pack}>{voiceId ? (version ? `${voiceId} │ ${version}` : voiceId) : '—'}</span>
                <Btn loading={pack.busy} onClick={pack.run}>
                  导入
                </Btn>
              </span>,
              packBar(pack, theme === 'light' ? 'light' : 'dark'),
            )}
            {row(
              'voice_profile',
              '档位',
              <GameSeg
                variant="setting"
                label="档位"
                value={prof?.id ?? ''}
                onChange={(v) => set({ profile: v, sample_steps: null, cfg_rate: null })}
                options={profiles.map((x) => ({
                  value: x.id,
                  label: profiles.filter((y) => y.variant === x.variant).length > 1 ? `${VARIANT[x.variant]} ${x.id || '默认'}` : VARIANT[x.variant],
                }))}
              />,
            )}
            {row(
              'voice_postprocess',
              '尾音处理',
              <Switch label="尾音处理" checked={(cur.postprocess ?? prof?.postprocess ?? 'none') === 'fix'} onChange={(on) => set({ postprocess: on ? 'fix' : 'none' })} />,
            )}
            {row(
              'voice_reference',
              '参考音频',
              <span className={styles.ref}>
                <Select
                  label="参考音频"
                  value={ref}
                  width={280}
                  options={refs.map((r) => ({ value: r.id, label: `${r.text.slice(0, 12)} │ ${r.duration_s.toFixed(1)} s` }))}
                  onChange={(v) => set({ reference_id: v })}
                />
                <IconBtn icon="play" size="sm" label="播放参考音频" disabled={ref === ''} onClick={() => void playReference(ref)} />
              </span>,
            )}
            {params(prof?.defaults ?? {})}
          </>
        )}
      </div>
      <div className={styles.foot}>
        {provider === 'openai_speech' ? (
          <Btn disabled={diffs(openai, OPENAI_EMPTY) === 0} disabledReason="当前均为默认值" onClick={() => setOpenaiDraft(OPENAI_EMPTY)}>
            恢复默认
          </Btn>
        ) : (
          <Btn disabled={KEYS.every((k) => cur[k] === null)} disabledReason="当前均为默认值" onClick={() => setDraft(UNSET)}>
            恢复默认
          </Btn>
        )}
      </div>
    </div>
  );


  const content = (
    <div className={styles.pane} data-voice="">
      {tab === 'log' ? log : cfg}
      {changed > 0 && (
        <div className={styles.save} role="group" aria-label="声线改动">
          <SaveNote offline={false} n={changed} sparse={false} />
          <span className={styles.sp} />
          <Btn variant="text" disabled={saving} onClick={drop}>
            撤销
          </Btn>
          <Btn variant="primary" loading={saving} disabled={noModel} disabledReason="请填写模型名称" onClick={apply}>
            应用
          </Btn>
        </div>
      )}
    </div>
  );

  const reason = voice.service.reason;
  return reason == null ? (
    content
  ) : (
    <PowerState state="unlinked" mode="block" title="语音合成" reason={voiceFailure(reason)} action={{ label: '前往配置', onClick: () => navigate({ page: 'settings', group: 'services', item: 'svc_tts' }) }}>
      {content}
    </PowerState>
  );
}
