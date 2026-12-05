// 角色页「声线」: 语音记录 plays fixed lines or the user's own in her voice, 声线 tunes the TTS profile; the tuning is a draft until 应用.
// A voice pack is imported from 声线 or from the empty pane of a character the service has no voice for.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type ImportState } from '../../bridge';
import { previewVoice, readCharacterVoice, readVoiceBinding, readVoiceReference, saveCharacterVoice } from '../../bridge/agentd';
import type { WireCharacterVoice, WireVoiceProfile, WireVoiceTuning } from '../../domain/wire';
import type { Toast } from '../../features/character/feedback';
import { useImportState } from '../../features/character/useImportState';
import { navigate } from '../../shell/nav';
import { Btn, Empty, ErrBar, Field, Fold, IconBtn, Select, Skel, Slider, SRow, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar, PowerState, TitleBar, type GameTab } from '../../ui/game';
import { SaveNote } from './Commit';
import { useAppTheme } from './CharacterSettings';
import { Panel } from './Panel';
import { voiceLanguage, voiceLines } from './voiceLines';
import rowStyles from './SettingRows.module.css';
import styles from './VoicePane.module.css';

export interface VoicePaneProps {
  character: string;
  toast: Toast;
}

type VoiceTab = 'log' | 'cfg';

const TABS: GameTab[] = [
  { id: 'log', label: '语音记录', icon: 'play', micro: 'VOICE LOG' },
  { id: 'cfg', label: '声线', icon: 'tune', micro: 'VOICE CFG' },
];

const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null };
const KEYS = Object.keys(UNSET) as Array<keyof WireVoiceTuning>;

const VARIANT: Record<WireVoiceProfile['variant'], string> = { v5turbo: '快速', v5dev: '细腻' };

type Param = 'temperature' | 'top_k' | 'sample_steps' | 'cfg_rate';
const PARAMS: Array<{ key: Param; label: string; min: number; max: number; step: number }> = [
  { key: 'temperature', label: '随机性', min: 0.1, max: 1.5, step: 0.05 },
  { key: 'top_k', label: '候选数', min: 1, max: 50, step: 1 },
  { key: 'sample_steps', label: '采样步数', min: 1, max: 64, step: 1 },
  { key: 'cfg_rate', label: '引导强度', min: 0, max: 3, step: 0.05 },
];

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
  base_mismatch: 'GPT-SoVITS 服务缺少这个声线需要的底模',
  voice_id_mismatch: '声线包与上传目标不符',
  disk_full: 'GPT-SoVITS 服务磁盘空间不足',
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

/** One clip at a time through Web Audio; `at` is the playing clip's id and how far it is. */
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
    (id: string, pcm: string, rate: number) => {
      stop();
      const audio = (ctx.current ??= new AudioContext());
      if (audio.state === 'suspended') void audio.resume();
      const src = audio.createBufferSource();
      const buf = toBuffer(audio, pcm, rate);
      src.buffer = buf;
      src.connect(audio.destination);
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

/** 声线 in the detail panel: its two tabs over her voice, read from agentd. */
export function VoicePane({ character, toast }: VoicePaneProps) {
  const [tab, setTab] = useState<VoiceTab>('log');
  const key = ['character', 'voice', character];
  const q = useQuery({ queryKey: key, queryFn: () => readCharacterVoice(character), enabled: character !== '' });
  const qc = useQueryClient();
  const pack = usePackImport(character, toast);
  const empty = (title: string) => (
    <>
      <Empty
        size="compact"
        title={title}
        action={
          <Btn variant="primary" loading={pack.busy} onClick={pack.run}>
            导入声线包
          </Btn>
        }
      />
      {packBar(pack)}
    </>
  );
  const body = q.isError ? (
    <ErrBar message={`读取声线失败：${q.error instanceof Error ? q.error.message : String(q.error)}`} onRetry={() => void q.refetch()} />
  ) : !q.data ? (
    <Skel rows={8} />
  ) : q.data.service.reason === 'no_voice' ? (
    empty('当前角色没有声线')
  ) : q.data.service.reason == null && q.data.service.profiles.length === 0 ? (
    empty('GPT-SoVITS 服务上没有这个声线')
  ) : (
    <VoiceBody
      key={character}
      character={character}
      voice={q.data}
      tab={tab}
      toast={toast}
      pack={pack}
      onSaved={(tuning) => qc.setQueryData<WireCharacterVoice>(key, (old) => old && { ...old, tuning })}
    />
  );
  return (
    <Panel tabs={TABS} value={tab} onTab={(id) => setTab(id as VoiceTab)} tail="Agentic Complex / Voice" pane="voice">
      {body}
    </Panel>
  );
}

interface VoiceBodyProps {
  character: string;
  voice: WireCharacterVoice;
  tab: VoiceTab;
  toast: Toast;
  pack: PackImport;
  onSaved: (t: WireVoiceTuning) => void;
}

type Clip = { pcm: string; rate: number; seconds: number };

function VoiceBody({ character, voice, tab, toast, pack, onSaved }: VoiceBodyProps) {
  const theme = useAppTheme();
  // Under the voice key, so an import's refresh reads it again.
  const binding = useQuery({ queryKey: ['character', 'voice', character, 'binding'], queryFn: () => readVoiceBinding(character) });
  const player = usePcmPlayer();
  const [draft, setDraft] = useState<WireVoiceTuning | null>(null);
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
  const changed = KEYS.filter((k) => cur[k] !== saved[k]).length;
  const listen = changed > 0 && against === 'draft' ? cur : saved;
  const clipKey = (t: string) => `${t}\n${JSON.stringify(listen)}`;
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
      player.play(id, hit.pcm, hit.rate);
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
        player.play(id, clip.pcm, clip.rate);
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

  const apply = () => {
    setSaving(true);
    saveCharacterVoice(character, cur).then(
      (r) => {
        if (!live.current) return;
        setSaving(false);
        setDraft(null);
        onSaved(r.tuning);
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
            <TitleBar title={g.name} micro={`Sec / ${g.key.toUpperCase()}`} count={g.lines.length} />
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
                        <span className={styles.tx} title={l.text}>
                          {l.text}
                        </span>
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
        {changed > 0 && (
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
  const cfg = (
    <div className={styles.cfg} data-voice-cfg="">
      <div className={styles.rows} data-theme={theme ?? 'dark'}>
        <SRow
          id="voice_pack"
          title="声线包"
          className={rowStyles.row}
          control={
            <span className={styles.ref}>
              <span className={styles.pack}>{voiceId ? (version ? `${voiceId} │ ${version}` : voiceId) : '—'}</span>
              <Btn loading={pack.busy} onClick={pack.run}>
                导入
              </Btn>
            </span>
          }
        >
          {packBar(pack, theme === 'light' ? 'light' : 'dark')}
        </SRow>
        <SRow
          id="voice_profile"
          title="档位"
          className={rowStyles.row}
          control={
            <GameSeg
              variant="setting"
              label="档位"
              value={prof?.id ?? ''}
              onChange={(v) => set({ profile: v, sample_steps: null, cfg_rate: null })}
              options={profiles.map((x) => ({
                value: x.id,
                label: profiles.filter((y) => y.variant === x.variant).length > 1 ? `${VARIANT[x.variant]} ${x.id || '默认'}` : VARIANT[x.variant],
              }))}
            />
          }
        />
        <SRow
          id="voice_postprocess"
          title="尾音处理"
          className={rowStyles.row}
          control={<Switch label="尾音处理" checked={(cur.postprocess ?? prof?.postprocess ?? 'none') === 'fix'} onChange={(on) => set({ postprocess: on ? 'fix' : 'none' })} />}
        />
        <SRow
          id="voice_reference"
          title="参考音频"
          className={rowStyles.row}
          control={
            <span className={styles.ref}>
              <Select
                label="参考音频"
                value={ref}
                width={280}
                options={refs.map((r) => ({ value: r.id, label: `${r.text.slice(0, 12)} │ ${r.duration_s.toFixed(1)} s` }))}
                onChange={(v) => set({ reference_id: v })}
              />
              <IconBtn icon="play" size="sm" label="播放参考音频" disabled={ref === ''} onClick={() => void playReference(ref)} />
            </span>
          }
        />
        <Fold label="高级参数">
          {PARAMS.map((x) => (
            <SRow
              key={x.key}
              id={`voice_${x.key}`}
              title={x.label}
              indent
              className={rowStyles.row}
              control={<Slider label={x.label} min={x.min} max={x.max} step={x.step} value={cur[x.key] ?? prof?.defaults[x.key] ?? x.min} onChange={(v) => set({ [x.key]: v })} />}
            />
          ))}
        </Fold>
      </div>
      <div className={styles.foot}>
        <Btn disabled={KEYS.every((k) => cur[k] === null)} disabledReason="当前均为默认值" onClick={() => setDraft(UNSET)}>
          恢复默认
        </Btn>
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
          <Btn variant="text" disabled={saving} onClick={() => setDraft(null)}>
            撤销
          </Btn>
          <Btn variant="primary" loading={saving} onClick={apply}>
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
