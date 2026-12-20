// 语音 › 声线 under Breeze: a character's reference clips (her package's, then the user's), which one is used, uploading and
// deleting the user's, and her own Breeze parameters. Each change is saved at once; the next line takes it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { AgentdCallError, del, post, put, readBreezeReferences, readBreezeVoice, readVoiceReference, seg } from '../../bridge/agentd';
import type { PickedHandle } from '../../bridge/protocol';
import { toBuffer } from '../../domain/pcm';
import { voiceUnsupported } from '../../domain/voiceState';
import type { WireBreezeReference, WireBreezeTuning, WireBreezeVoice } from '../../domain/wire';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { Btn, Dialog, Empty, ErrBar, Field, Fold, IconBtn, Pill, PresetField, SecHead, Skel, Slider, SRow } from '../../ui';
import { GameSeg } from '../../ui/game';
import { failure } from './api';
import { useAppTheme } from './useAppTheme';
import rowStyles from './SettingRows.module.css';
import styles from './BreezeVoice.module.css';

export interface BreezeVoiceProps {
  characterId: string;
  /** Her voice's language, null when she has no voice; Breeze speaks zh and en only. */
  language: string | null;
  toast?: Toast;
}

type Lang = 'zh' | 'en';
const EMOTIONS = ['happy', 'sad', 'angry', 'surprised', 'afraid', 'shy', 'worried', 'puzzled', 'serious', 'confident', 'sulky', 'disdain', 'hurt', 'sleepy'] as const;
const REFUSALS = ['too_short', 'too_long', 'no_text', 'unsupported_format'] as const;
/** A slider or a typed field saves once it rests this long. */
const SETTLE_MS = 400;

export const refsKey = (character: string, lang: Lang) => ['character', 'voice', character, 'breeze', 'references', lang];
export const voiceKey = (character: string) => ['character', 'voice', character, 'breeze', 'tuning'];

const failText = (e: unknown) => {
  const f = failure(e);
  return f.detail ?? f.text;
};

/** An upload agentd refused, as a sentence; null for another failure. */
function refusal(e: unknown): string | null {
  const code = REFUSALS.find((r) => e instanceof AgentdCallError && e.code === r);
  return code ? i18next.t(`character:breeze.refused.${code}`) : null;
}

/** One clip at a time through Web Audio; `playing` is its id. */
function useClipPlayer() {
  const ctx = useRef<AudioContext | null>(null);
  const src = useRef<AudioBufferSourceNode | null>(null);
  const closed = useRef(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const stop = useCallback(() => {
    const s = src.current;
    src.current = null;
    if (s) {
      s.onended = null;
      s.stop();
    }
    setPlaying(null);
  }, []);
  const play = useCallback(
    (id: string, pcm: string, rate: number) => {
      if (closed.current) return;
      stop();
      const audio = (ctx.current ??= new AudioContext());
      if (audio.state === 'suspended') void audio.resume();
      const s = audio.createBufferSource();
      s.buffer = toBuffer(audio, pcm, rate);
      s.connect(audio.destination);
      s.onended = () => {
        if (src.current !== s) return;
        src.current = null;
        setPlaying(null);
      };
      src.current = s;
      s.start();
      setPlaying(id);
    },
    [stop],
  );
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      stop();
      void ctx.current?.close();
      ctx.current = null;
    };
  }, [stop]);
  return { playing, play, stop };
}

export function BreezeVoice({ characterId, language, toast }: BreezeVoiceProps) {
  const { t } = useTranslation(['character', 'common']);
  const lang: Lang | null = language === 'zh' || language === 'en' ? language : null;
  if (!lang) {
    return (
      <div data-breeze-voice="" data-unsupported="">
        <Empty
          size="compact"
          title={voiceUnsupported(language == null ? 'unsupported:no_voice' : 'unsupported:language_unsupported') ?? ''}
          action={
            <Btn go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'svc_tts' })}>
              {t('breeze.toServices')}
            </Btn>
          }
        />
      </div>
    );
  }
  return <BreezeBody key={`${characterId}:${lang}`} characterId={characterId} lang={lang} toast={toast} />;
}

function BreezeBody({ characterId, lang, toast }: { characterId: string; lang: Lang; toast?: Toast }) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const theme = useAppTheme() ?? 'dark';
  const refs = useQuery({ queryKey: refsKey(characterId, lang), queryFn: () => readBreezeReferences(characterId, lang) });
  const voice = useQuery({ queryKey: voiceKey(characterId), queryFn: () => readBreezeVoice(characterId) });
  const player = useClipPlayer();
  // Only the newest play plays.
  const asked = useRef(0);
  const [draft, setDraft] = useState<WireBreezeTuning | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingClip, setLoadingClip] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [asking, setAsking] = useState<WireBreezeReference | null>(null);
  const [picked, setPicked] = useState<PickedHandle | null>(null);
  const [words, setWords] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [table, setTable] = useState<Lang>(lang);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<WireBreezeTuning | null>(null);

  const send = useCallback(
    (next: WireBreezeTuning) => {
      pending.current = null;
      put<{ tuning: WireBreezeTuning }>(`/characters/${seg(characterId)}/voice/breeze`, { tuning: next }).then(
        (r) => {
          setError(null);
          qc.setQueryData<WireBreezeVoice>(voiceKey(characterId), (old) => old && { ...old, tuning: r.tuning });
          setDraft((d) => (d === next ? null : d));
          void qc.invalidateQueries({ queryKey: refsKey(characterId, lang) });
        },
        (e: unknown) => {
          setDraft((d) => (d === next ? null : d));
          setError(i18next.t('character:breeze.failed', { what: i18next.t('character:breeze.saveWhat'), error: failText(e) }));
          void qc.invalidateQueries({ queryKey: voiceKey(characterId) });
        },
      );
    },
    [characterId, lang, qc],
  );
  // A change still settling is saved when the pane closes.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      if (pending.current) send(pending.current);
    },
    [send],
  );

  const cur = draft ?? voice.data?.tuning ?? null;
  const save = (patch: Partial<WireBreezeTuning>, wait = 0) => {
    if (!cur) return;
    const next = { ...cur, ...patch };
    setDraft(next);
    if (timer.current) clearTimeout(timer.current);
    pending.current = next;
    if (wait === 0) send(next);
    else timer.current = setTimeout(() => send(next), wait);
  };

  if (refs.isError || voice.isError) {
    return (
      <ErrBar
        message={t('breeze.readFailed', { error: failText(refs.error ?? voice.error) })}
        onRetry={() => {
          void refs.refetch();
          void voice.refetch();
        }}
      />
    );
  }
  if (!refs.data || !voice.data || !cur) return <Skel rows={6} />;
  const defaults = voice.data.defaults;
  const clips = refs.data;
  const chosen = clips.some((c) => c.id === cur.reference_id) ? cur.reference_id : (clips.find((c) => c.current)?.id ?? null);

  const play = (clip: WireBreezeReference) => {
    const n = ++asked.current;
    if (player.playing === clip.id) {
      setLoadingClip(null);
      return player.stop();
    }
    setError(null);
    setLoadingClip(clip.id);
    readVoiceReference(characterId, '', clip.id).then(
      (r) => {
        if (n !== asked.current) return;
        setLoadingClip(null);
        player.play(clip.id, r.pcm_base64, r.sample_rate);
      },
      (e: unknown) => {
        if (n === asked.current) setLoadingClip(null);
        setError(t('breeze.failed', { what: t('breeze.play'), error: failText(e) }));
      },
    );
  };
  const remove = (clip: WireBreezeReference) => {
    setError(null);
    setDeletingId(clip.id);
    return del<{ tuning: WireBreezeTuning }>(`/characters/${seg(characterId)}/voice/references/${seg(clip.id)}`).then(
      (r) => {
        setDeletingId((id) => (id === clip.id ? null : id));
        qc.setQueryData<WireBreezeVoice>(voiceKey(characterId), (old) => old && { ...old, tuning: r.tuning });
        setDraft((d) => d && { ...d, reference_id: r.tuning.reference_id });
        void qc.invalidateQueries({ queryKey: refsKey(characterId, lang) });
        toast?.(t('breeze.deleted'));
      },
      (e: unknown) => {
        setDeletingId((id) => (id === clip.id ? null : id));
        setError(t('breeze.failed', { what: t('breeze.delete'), error: failText(e) }));
      },
    );
  };
  const pick = async () => {
    setError(null);
    let file: PickedHandle | null;
    try {
      file = await getBridge().files.pickFile({ purpose: 'voice_reference' });
    } catch (e) {
      return setError(t('breeze.failed', { what: t('breeze.upload'), error: failText(e) }));
    }
    if (!file) return;
    setPicked(file);
    setWords('');
    setRefused(null);
  };
  const add = () => {
    if (!picked) return;
    setError(null);
    setAdding(true);
    post<WireBreezeReference>(`/characters/${seg(characterId)}/voice/references`, { path: picked, text: words, language: lang }).then(
      () => {
        setAdding(false);
        setPicked(null);
        setWords('');
        setRefused(null);
        void qc.invalidateQueries({ queryKey: refsKey(characterId, lang) });
        toast?.(t('breeze.uploaded'));
      },
      (e: unknown) => {
        setAdding(false);
        setRefused(refusal(e) ?? t('breeze.failed', { what: t('breeze.upload'), error: failText(e) }));
      },
    );
  };

  const words1 = (c: WireBreezeReference) => c.text ?? c.name ?? c.id;
  const clipRow = (c: WireBreezeReference) => {
    const on = c.id === chosen;
    const isLoading = loadingClip === c.id;
    const isDeleting = deletingId === c.id;
    return (
      <SRow
        key={c.id}
        id={`breeze_ref_${c.id}`}
        title={words1(c)}
        desc={c.duration_s != null ? t('breeze.clipDesc', { text: words1(c), seconds: c.duration_s.toFixed(1) }) : words1(c)}
        className={`${rowStyles.row} ${styles.fit}`}
        data-clip={c.id}
        data-current={on || undefined}
        control={
          <span className={styles.ctl}>
            <IconBtn
              icon={player.playing === c.id ? 'stop' : 'play'}
              size="sm"
              label={player.playing === c.id ? t('breeze.stop') : t('breeze.play')}
              disabled={isLoading || isDeleting}
              disabledReason={isDeleting ? t('breeze.deleting') : t('breeze.loading')}
              onClick={() => play(c)}
            />
            {on ? (
              <Pill tone="accent">{t('breeze.current')}</Pill>
            ) : (
              <Btn size="sm" variant="secondary" disabled={isDeleting} disabledReason={t('breeze.deleting')} onClick={() => save({ reference_id: c.id })}>
                {t('breeze.use')}
              </Btn>
            )}
            {c.source === 'user' && (
              <IconBtn icon="del" size="sm" label={t('breeze.delete')} disabled={isDeleting} disabledReason={t('breeze.deleting')} onClick={() => setAsking(c)} />
            )}
          </span>
        }
      />
    );
  };

  // 恢复默认 of 高级参数 sets every parameter in it back at once; 情绪强度 is set back on its slider.
  const resetAdvanced = (
    <Btn
      size="sm"
      disabled={cur.temperature == null && cur.top_k == null && cur.seed == null && cur.instructions == null}
      disabledReason={t('breeze.allDefault')}
      onClick={() => save({ temperature: null, top_k: null, seed: null, instructions: null })}
    >
      {t('breeze.reset')}
    </Btn>
  );
  const preset = (key: 'temperature' | 'top_k' | 'seed', min: number, max: number, step: number, base: string) => {
    const value = cur[key];
    return (
      // Remounted when it turns set or unset, so its 自定义 does not outlive a reset.
      <PresetField
        key={value == null ? 'unset' : 'set'}
        label={t(`breeze.${key === 'top_k' ? 'topK' : key}`)}
        presets={[{ value: 'unset', label: base }]}
        value={value ?? 'unset'}
        min={min}
        max={max}
        step={step}
        int={step === 1}
        onChange={(v) => {
          if (typeof v === 'number') save({ [key]: v }, SETTLE_MS);
          else if (v === 'unset') save({ [key]: null });
        }}
      />
    );
  };
  const setInstruction = (emotion: string, text: string) => {
    const tables = { ...cur.instructions };
    const one: Record<string, string> = { ...tables[table] };
    if (text) one[emotion] = text;
    else delete one[emotion];
    if (Object.keys(one).length > 0) tables[table] = one;
    else delete tables[table];
    save({ instructions: Object.keys(tables).length > 0 ? tables : null }, SETTLE_MS);
  };
  const strength = cur.emotion_strength ?? defaults.emotion_strength;
  const mine = clips.filter((c) => c.source === 'user');

  return (
    <>
      <div className={styles.breeze} data-breeze-voice="">
        {error && <ErrBar message={error} actions={<IconBtn icon="close" size="sm" label={t('common:actions.close')} onClick={() => setError(null)} />} />}
        {clips.some((c) => c.source === 'package') && (
          <div className={styles.group} role="group" aria-label={t('breeze.packageClips')}>
            <SecHead title={t('breeze.packageClips')} />
            <div className={rowStyles.plate} data-theme={theme}>
              {clips.filter((c) => c.source === 'package').map(clipRow)}
            </div>
          </div>
        )}
        <div className={styles.group} role="group" aria-label={t('breeze.userClips')}>
          <SecHead title={t('breeze.userClips')} />
          <div className={rowStyles.plate} data-theme={theme}>
            {mine.map(clipRow)}
            <SRow
              id="breeze_upload"
              title={t('breeze.upload')}
              desc={t('breeze.uploadDesc')}
              tip={t('breeze.uploadTip')}
              className={`${rowStyles.row} ${styles.fit}`}
              control={
                <Btn variant="secondary" icon="upload" disabled={adding} onClick={() => void pick()}>
                  {t('breeze.pickFile')}
                </Btn>
              }
            />
            {picked && (
              <SRow
                id="breeze_upload_words"
                title={t('breeze.words')}
                desc={t('breeze.wordsDesc', { file: picked.displayName })}
                className={rowStyles.row}
                indent
                control={
                  <span className={styles.ctl} data-upload="">
                    <Btn variant="secondary" loading={adding} disabled={!words.trim()} disabledReason={t('breeze.wordsFirst')} onClick={add}>
                      {t('breeze.add')}
                    </Btn>
                    <Btn
                      variant="text"
                      disabled={adding}
                      onClick={() => {
                        setPicked(null);
                        setWords('');
                      }}
                    >
                      {t('breeze.cancel')}
                    </Btn>
                  </span>
                }
              >
                <Field
                  label={t('breeze.words')}
                  placeholder={t('breeze.wordsPlaceholder')}
                  value={words}
                  maxLength={1000}
                  disabled={adding}
                  invalid={refused != null}
                  error={refused ?? undefined}
                  onChange={(v) => {
                    setWords(v);
                    setRefused(null);
                  }}
                />
              </SRow>
            )}
          </div>
        </div>
        <div className={rowStyles.plate} data-theme={theme}>
          <SRow
            id="breeze_strength"
            title={t('breeze.strength')}
            desc={t('breeze.strengthDesc')}
            tip={t('breeze.strengthTip')}
            className={`${rowStyles.row} ${styles.lead}`}
            control={
              <span className={styles.ctl}>
                <Slider
                  label={t('breeze.strength')}
                  min={1}
                  max={3}
                  step={0.1}
                  digits={1}
                  defaultValue={defaults.emotion_strength}
                  value={strength}
                  onChange={(v) => save({ emotion_strength: Math.round(v * 10) / 10 }, SETTLE_MS)}
                />
              </span>
            }
          />
        </div>
        <Fold variant="head" label={t('breeze.advanced')} open={advanced} onToggle={setAdvanced} right={resetAdvanced}>
          <div className={rowStyles.plate} data-theme={theme} data-breeze-advanced="">
            <SRow id="breeze_temperature" title={t('breeze.temperature')} desc={t('breeze.temperatureDesc')} className={rowStyles.row} control={preset('temperature', 0.1, 2, 0.05, t('breeze.default'))} />
            <SRow id="breeze_top_k" title={t('breeze.topK')} desc={t('breeze.topKDesc')} className={rowStyles.row} control={preset('top_k', 1, 100, 1, t('breeze.default'))} />
            <SRow id="breeze_seed" title={t('breeze.seed')} desc={t('breeze.seedDesc')} className={rowStyles.row} control={preset('seed', 0, 2 ** 31 - 1, 1, t('breeze.seedRandom'))} />
          </div>
          <Fold
            label={t('breeze.instructions')}
            open={instructionsOpen}
            onToggle={setInstructionsOpen}
            right={
              <GameSeg
                label={t('breeze.instructions')}
                value={table}
                options={(['zh', 'en'] as const).map((l) => ({ value: l, label: t(`breeze.instructionLang.${l}`) }))}
                onChange={(v) => setTable(v as Lang)}
              />
            }
          >
            <div className={rowStyles.plate} data-theme={theme}>
              {EMOTIONS.map((emotion) => {
                const name = t(`breeze.emotion.${emotion}`);
                return (
                  <SRow
                    key={`${table}:${emotion}`}
                    id={`breeze_instruction_${emotion}`}
                    title={name}
                    desc={defaults.instructions[table][emotion] || t('breeze.noInstruction')}
                    className={`${rowStyles.row} ${styles.lead}`}
                    control={
                      <span className={styles.input}>
                        <Field
                          label={`${t('breeze.instructions')} ${name}`}
                          placeholder={defaults.instructions[table][emotion] || t('breeze.noInstruction')}
                          value={cur.instructions?.[table]?.[emotion] ?? ''}
                          maxLength={200}
                          onChange={(v) => setInstruction(emotion, v)}
                        />
                      </span>
                    }
                  />
                );
              })}
            </div>
          </Fold>
        </Fold>
      </div>
      <Dialog
        open={asking != null}
        danger
        title={t('breeze.deleteTitle')}
        onClose={() => setAsking(null)}
        footer={
          <>
            <Btn variant="secondary" kbd="esc" onClick={() => setAsking(null)}>
              {t('breeze.cancel')}
            </Btn>
            <Btn
              variant="danger"
              onClick={() => {
                const clip = asking;
                setAsking(null);
                if (clip) void remove(clip);
              }}
            >
              {t('breeze.delete')}
            </Btn>
          </>
        }
      >
        {asking && <p>{t('breeze.deleteNote', { text: words1(asking) })}</p>}
        {asking && asking.id === chosen && <ErrBar tone="warning" message={t('breeze.deleteCurrent')} />}
      </Dialog>
    </>
  );
}
