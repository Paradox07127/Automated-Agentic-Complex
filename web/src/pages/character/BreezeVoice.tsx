import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AgentdCallError, del, post, put, readBreezeReferences, readBreezeVoice, readVoiceReference, seg } from '../../bridge/agentd';
import { usePcmPlayer } from './usePcmPlayer';
import { decodeMono, toBase64 } from '../../domain/pcm';
import { voiceUnsupported } from '../../domain/voiceState';
import type { WireBreezeReference, WireBreezeTuning, WireBreezeVoice } from '../../domain/wire';
import i18next from '../../i18n';
import { Confirm, type Toast } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { Btn, Empty, ErrBar, Field, Fold, IconBtn, Pill, PresetField, SecHead, Skel, Slider, SRow } from '../../ui';
import { GameSeg } from '../../ui/game';
import { failure } from './api';
import { useAppTheme } from './useAppTheme';
import rowStyles from './SettingRows.module.css';
import styles from './BreezeVoice.module.css';

interface BreezeVoiceProps {
  characterId: string;
  /** Her voice's language, null when she has no voice; Breeze speaks zh and en only. */
  language: string | null;
  toast: Toast;
}

type Lang = 'zh' | 'en';
const EMOTIONS = ['happy', 'sad', 'angry', 'surprised', 'afraid', 'shy', 'worried', 'puzzled', 'serious', 'confident', 'sulky', 'disdain', 'hurt', 'sleepy'] as const;
const REFUSALS = ['too_short', 'too_long', 'no_text'] as const;
/** The clip length agentd takes, in seconds (voice/references.py SHORTEST_S, LONGEST_S). */
const CLIP_S = { min: 2, max: 30 };
/** The rate of the samples agentd takes (voice/references.py RATE). */
const CLIP_RATE = 24000;
const FORMATS = '.wav,.mp3,.m4a,.ogg,.flac';
/** Decoding a larger file would take gigabytes; no clip of 30 s comes near it. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const SETTLE_MS = 400;

export const refsKey = (character: string, lang: Lang) => ['character', 'voice', character, 'breeze', 'references', lang];
export const voiceKey = (character: string) => ['character', 'voice', character, 'breeze', 'tuning'];

export const failText = (e: unknown) => {
  const f = failure(e);
  return f.detail ?? f.text;
};

const failed = (what: string, e: unknown) => i18next.t('character:breeze.failed', { what, error: failText(e) });

/** An upload agentd refused, as a sentence; null for another failure. */
function refusal(e: unknown): string | null {
  const code = REFUSALS.find((r) => e instanceof AgentdCallError && e.code === r);
  return code ? i18next.t(`character:breeze.refused.${code}`, CLIP_S) : null;
}

const spoken = (c: WireBreezeReference) => c.text ?? c.name ?? c.id;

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
            <Btn go onClick={() => navigate({ page: 'features', item: 'svc_tts' })}>
              {t('breeze.toServices')}
            </Btn>
          }
        />
      </div>
    );
  }
  return <BreezeBody key={`${characterId}:${lang}`} characterId={characterId} lang={lang} toast={toast} />;
}

function BreezeBody({ characterId, lang, toast }: { characterId: string; lang: Lang; toast: Toast }) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const theme = useAppTheme() ?? 'dark';
  const refs = useQuery({ queryKey: refsKey(characterId, lang), queryFn: () => readBreezeReferences(characterId, lang) });
  const voice = useQuery({ queryKey: voiceKey(characterId), queryFn: () => readBreezeVoice(characterId) });
  const player = usePcmPlayer();
  // Only the newest play plays.
  const asked = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<WireBreezeTuning | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingClip, setLoadingClip] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [asking, setAsking] = useState<WireBreezeReference | null>(null);
  const [picked, setPicked] = useState<{ file: string; pcm: Int16Array } | null>(null);
  const [words, setWords] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [table, setTable] = useState<Lang>(lang);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<WireBreezeTuning | null>(null);
  const sent = useRef(0);

  const rereadClips = useCallback(() => void qc.invalidateQueries({ queryKey: refsKey(characterId, lang) }), [characterId, lang, qc]);
  const send = useCallback(
    (next: WireBreezeTuning) => {
      pending.current = null;
      // Each PUT carries the whole tuning, and the newest includes every earlier change: only its answer counts.
      const n = ++sent.current;
      put<{ tuning: WireBreezeTuning }>(`/characters/${seg(characterId)}/voice/breeze`, { tuning: next }).then(
        (r) => {
          if (n !== sent.current) return;
          setError(null);
          qc.setQueryData<WireBreezeVoice>(voiceKey(characterId), (old) => old && { ...old, tuning: r.tuning });
          setDraft((d) => (d === next ? null : d));
          rereadClips();
        },
        (e: unknown) => {
          if (n !== sent.current) return;
          setDraft((d) => (d === next ? null : d));
          setError(failed(i18next.t('character:breeze.saveWhat'), e));
          void qc.invalidateQueries({ queryKey: voiceKey(characterId) });
        },
      );
    },
    [characterId, qc, rereadClips],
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
    if (player.at === clip.id) {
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
        if (n !== asked.current) return;
        setLoadingClip(null);
        setError(failed(t('breeze.play'), e));
      },
    );
  };
  const remove = (clip: WireBreezeReference) => {
    setError(null);
    setDeletingId(clip.id);
    void del<{ tuning: WireBreezeTuning }>(`/characters/${seg(characterId)}/voice/references/${seg(clip.id)}`).then(
      (r) => {
        qc.setQueryData<WireBreezeVoice>(voiceKey(characterId), (old) => old && { ...old, tuning: r.tuning });
        setDraft((d) => d && { ...d, reference_id: r.tuning.reference_id });
        rereadClips();
        toast(t('breeze.deleted'));
      },
      (e: unknown) => setError(failed(t('breeze.delete'), e)),
    ).finally(() => setDeletingId((id) => (id === clip.id ? null : id)));
  };
  const draftOf = (clip: typeof picked) => {
    setPicked(clip);
    setWords('');
    setRefused(null);
  };
  const pick = async (file: File) => {
    setError(null);
    const refuse = (why: 'too_short' | 'too_long' | 'unsupported_format') => setError(t(`breeze.refused.${why}`, CLIP_S));
    if (file.size > MAX_FILE_BYTES) return refuse('too_long');
    let data;
    try {
      data = await file.arrayBuffer();
    } catch (e: unknown) {
      return setError(failed(t('breeze.add'), e));
    }
    const pcm = await decodeMono(data, CLIP_RATE).catch(() => null);
    if (!pcm) return refuse('unsupported_format');
    if (pcm.length < CLIP_S.min * CLIP_RATE) return refuse('too_short');
    if (pcm.length > CLIP_S.max * CLIP_RATE) return refuse('too_long');
    draftOf({ file: file.name, pcm });
  };
  const add = () => {
    if (!picked) return;
    setError(null);
    setAdding(true);
    post<WireBreezeReference>(`/characters/${seg(characterId)}/voice/references`, { pcm_base64: toBase64(picked.pcm), name: picked.file.replace(/\.[^.]+$/, ''), text: words, language: lang }).then(
      () => {
        setAdding(false);
        draftOf(null);
        rereadClips();
        toast(t('breeze.uploaded'));
      },
      (e: unknown) => {
        setAdding(false);
        setRefused(refusal(e) ?? failed(t('breeze.upload'), e));
      },
    );
  };

  const clipRow = (c: WireBreezeReference) => {
    const on = c.id === chosen;
    const isLoading = loadingClip === c.id;
    const isDeleting = deletingId === c.id;
    return (
      <SRow
        key={c.id}
        id={`breeze_ref_${c.id}`}
        title={spoken(c)}
        desc={c.duration_s != null ? t('breeze.clipDesc', { seconds: c.duration_s.toFixed(1) }) : undefined}
        className={`${rowStyles.row} ${styles.fit}`}
        data-clip={c.id}
        data-current={on || undefined}
        control={
          <span className={styles.ctl}>
            <IconBtn
              icon={player.at === c.id ? 'stop' : 'play'}
              size="sm"
              label={player.at === c.id ? t('breeze.stop') : t('breeze.play')}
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
      <PresetField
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
  const packaged = clips.filter((c) => c.source === 'package');

  return (
    <>
      <div className={styles.breeze} data-breeze-voice="">
        {error && <ErrBar message={error} actions={<IconBtn icon="close" size="sm" label={t('common:actions.close')} onClick={() => setError(null)} />} />}
        {packaged.length > 0 && (
          <div className={styles.group} role="group" aria-label={t('breeze.packageClips')}>
            <SecHead title={t('breeze.packageClips')} />
            <div className={rowStyles.plate} data-theme={theme}>
              {packaged.map(clipRow)}
            </div>
          </div>
        )}
        <div className={styles.group} role="group" aria-label={t('breeze.userClips')}>
          <SecHead title={t('breeze.userClips')} />
          <div className={rowStyles.plate} data-theme={theme}>
            {clips.filter((c) => c.source === 'user').map(clipRow)}
            <SRow
              id="breeze_upload"
              title={t('breeze.upload')}
              desc={t('breeze.uploadDesc')}
              tip={t('breeze.uploadTip')}
              className={`${rowStyles.row} ${styles.fit}`}
              control={
                <>
                  <input
                    ref={input}
                    type="file"
                    hidden
                    accept={FORMATS}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void pick(file);
                      // The same file picked again reports a change only from an empty input.
                      e.target.value = '';
                    }}
                  />
                  <Btn variant="secondary" icon="upload" disabled={adding} onClick={() => input.current?.click()}>
                    {t('breeze.pickFile')}
                  </Btn>
                </>
              }
            />
            {picked && (
              <SRow
                id="breeze_upload_words"
                title={t('breeze.words')}
                desc={t('breeze.wordsDesc', { file: picked.file })}
                className={rowStyles.row}
                indent
                control={
                  <span className={styles.ctl} data-upload="">
                    <Btn variant="secondary" loading={adding} disabled={!words.trim()} disabledReason={t('breeze.wordsFirst')} onClick={add}>
                      {t('breeze.add')}
                    </Btn>
                    <Btn variant="text" disabled={adding} onClick={() => draftOf(null)}>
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
      {asking && (
        <Confirm
          danger
          tail="del"
          kbd="esc"
          title={t('breeze.deleteTitle')}
          note={t('breeze.deleteNote', { text: spoken(asking) })}
          warning={asking.id === chosen ? t('breeze.deleteCurrent') : undefined}
          cancelLabel={t('breeze.cancel')}
          confirmLabel={t('breeze.delete')}
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            remove(asking);
          }}
        />
      )}
    </>
  );
}
