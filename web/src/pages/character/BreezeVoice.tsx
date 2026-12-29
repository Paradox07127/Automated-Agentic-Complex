import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AgentdCallError, agentdDetail, del, post, put, readBreezeReferences, readBreezeVoice, readVoiceReference, seg } from '../../bridge/agentd';
import { usePcmPlayer } from './usePcmPlayer';
import { decodeMono, toBase64 } from '../../domain/pcm';
import { voiceUnsupported } from '../../domain/voiceState';
import type { WireBreezeReference, WireBreezeTuning, WireBreezeVoice } from '../../domain/wire';
import i18next from '../../i18n';
import { Confirm, type Toast } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { Btn, Empty, ErrBar, Field, Fold, IconBtn, Menu, PresetField, ReadIssue, SecHead, Skel, Slider, SRow } from '../../ui';
import { explain } from '../../domain/errorText';
import { SETTLE_MS, useAutosave } from './useAutosave';
import rowStyles from '../../ui/PaneRow.module.css';
import styles from './BreezeVoice.module.css';

interface BreezeVoiceProps {
  characterId: string;
  /** Her voice's language, null when she has no voice; Breeze speaks zh and en only. */
  language: string | null;
  toast: Toast;
}

type Lang = 'zh' | 'en';
export const EMOTIONS = ['happy', 'sad', 'angry', 'surprised', 'afraid', 'shy', 'worried', 'puzzled', 'serious', 'confident', 'sulky', 'disdain', 'hurt', 'sleepy'] as const;
type Emotion = (typeof EMOTIONS)[number];
/** What a clip speaks: base is every line without an emotion of its own clip. */
interface Uses {
  base: boolean;
  emotions: readonly Emotion[];
}
const REFUSALS = ['too_short', 'too_long', 'no_text'] as const;
/** The clip length agentd takes, in seconds (voice/references.py SHORTEST_S, LONGEST_S). */
const CLIP_S = { min: 2, max: 30 };
/** The rate of the samples agentd takes (voice/references.py RATE). */
const CLIP_RATE = 24000;
const FORMATS = '.wav,.mp3,.m4a,.ogg,.flac';
/** Decoding a larger file would take gigabytes; no clip of 30 s comes near it. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

export const refsKey = (character: string, lang: Lang) => ['character', 'voice', character, 'breeze', 'references', lang];
export const voiceKey = (character: string) => ['character', 'voice', character, 'breeze', 'tuning'];

/** agentd's own sentence for the refusal, when it has one (speech.py voice save). */
export const failText = (e: unknown) => agentdDetail(e) || explain(e).text;

const failed = (what: string, e: unknown) => i18next.t('character:breeze.failed', { what, error: failText(e) });

/** An upload agentd refused, as a sentence; null for another failure. */
function refusal(e: unknown): string | null {
  const code = REFUSALS.find((r) => e instanceof AgentdCallError && e.code === r);
  return code ? i18next.t(`character:breeze.refused.${code}`, CLIP_S) : null;
}

const PLAIN: Uses = { base: true, emotions: [] };

const spoken = (c: WireBreezeReference) => c.text ?? c.name ?? c.id;

/** The lines a clip speaks, on a key that opens the list to tick them in; baseLocked: another clip has to take 平时 over. */
function UsedFor({ uses, baseLocked, onBase, onEmotion }: { uses: Uses; baseLocked?: boolean; onBase: (on: boolean) => void; onEmotion: (e: Emotion, on: boolean) => void }) {
  const { t } = useTranslation('character');
  const names = [...(uses.base ? [t('breeze.plain')] : []), ...uses.emotions.map((e) => t(`breeze.emotion.${e}`))];
  const more = names.length > 2 ? ` +${names.length - 2}` : '';
  return (
    <Menu
      label={t('breeze.usedFor', { uses: names.join(t('breeze.usesJoin')) || t('breeze.unused') })}
      align="right"
      trigger={{ className: styles.uses!, text: names.length ? names.slice(0, 2).join(t('breeze.usesJoin')) + more : t('breeze.unused'), listLabel: t('breeze.usedForList') }}
      items={[
        { kind: 'item', label: t('breeze.plain'), checked: uses.base, disabled: baseLocked, reason: t('breeze.plainLocked'), onSelect: () => onBase(!uses.base) },
        { kind: 'sep' },
        ...EMOTIONS.map((e) => ({ kind: 'item' as const, label: t(`breeze.emotion.${e}`), checked: uses.emotions.includes(e), onSelect: () => onEmotion(e, !uses.emotions.includes(e)) })),
      ]}
    />
  );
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
  const refs = useQuery({ queryKey: refsKey(characterId, lang), queryFn: () => readBreezeReferences(characterId, lang) });
  const voice = useQuery({ queryKey: voiceKey(characterId), queryFn: () => readBreezeVoice(characterId) });
  const player = usePcmPlayer();
  // Only the newest play plays.
  const asked = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingClip, setLoadingClip] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [asking, setAsking] = useState<WireBreezeReference | null>(null);
  const [picked, setPicked] = useState<{ file: string; pcm: Int16Array } | null>(null);
  const [words, setWords] = useState('');
  const [uses, setUses] = useState<Uses>(PLAIN);
  const [refused, setRefused] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  const rereadClips = () => void qc.invalidateQueries({ queryKey: refsKey(characterId, lang) });
  const { cur, set: save, flush } = useAutosave(voice.data?.tuning, {
    put: (tuning) => put<{ tuning: WireBreezeTuning }>(`/characters/${seg(characterId)}/voice/breeze`, { tuning }),
    saved: (r) => {
      setError(null);
      qc.setQueryData<WireBreezeVoice>(voiceKey(characterId), (old) => old && { ...old, tuning: r.tuning });
      rereadClips();
    },
    failed: (e) => {
      setError(failed(i18next.t('character:breeze.saveWhat'), e));
      void qc.invalidateQueries({ queryKey: voiceKey(characterId) });
    },
  });

  const issues = (
    <>
      <ReadIssue q={refs} what={t('common:nav.voice')} />
      <ReadIssue q={voice} what={t('common:nav.voice')} />
    </>
  );
  if (!refs.data || !voice.data || !cur) return <>{issues}<Skel rows={6} still={refs.isError || voice.isError} /></>;
  const defaults = voice.data.defaults;
  const clips = refs.data;
  const chosen = clips.some((c) => c.id === cur.reference_id) ? cur.reference_id : (clips.find((c) => c.current)?.id ?? null);

  const usesOf = (c: WireBreezeReference): Uses => ({
    base: c.id === chosen,
    // A change shows at once; what the user did not change, and a clip of another language, is as agentd answers.
    emotions: EMOTIONS.filter((e) => {
      const given = cur.emotion_references?.[e];
      return given === null || clips.some((x) => x.id === given) ? given === c.id : c.emotions.includes(e);
    }),
  });

  const play = (clip: WireBreezeReference) => {
    const n = ++asked.current;
    if (player.at === clip.id) {
      setLoadingClip(null);
      return player.stop();
    }
    setError(null);
    setLoadingClip(clip.id);
    readVoiceReference(characterId, clip.id).then(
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
        rereadClips();
        toast(t('breeze.deleted'));
      },
      (e: unknown) => setError(failed(t('breeze.delete'), e)),
    ).finally(() => setDeletingId((id) => (id === clip.id ? null : id)));
  };
  const draftOf = (clip: typeof picked) => {
    setPicked(clip);
    setWords('');
    setUses(PLAIN);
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
  const add = async () => {
    if (!picked) return;
    setError(null);
    setAdding(true);
    // agentd changes the tuning with the clip, so a change still waiting goes first.
    await flush();
    post<WireBreezeReference>(`/characters/${seg(characterId)}/voice/references`, { pcm_base64: toBase64(picked.pcm), name: picked.file.replace(/\.[^.]+$/, ''), text: words, language: lang, ...uses }).then(
      () => {
        setAdding(false);
        draftOf(null);
        void qc.invalidateQueries({ queryKey: voiceKey(characterId) });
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
    const used = usesOf(c);
    const isLoading = loadingClip === c.id;
    const isDeleting = deletingId === c.id;
    return (
      <SRow tone="dark"
        key={c.id}
        id={`breeze_ref_${c.id}`}
        title={spoken(c)}
        desc={c.duration_s != null ? t('breeze.clipDesc', { seconds: c.duration_s.toFixed(1) }) : undefined}
        className={`${rowStyles.row} ${styles.fit}`}
        data-clip={c.id}
        data-current={used.base || undefined}
        control={
          <span className={styles.ctl}>
            <UsedFor
              uses={used}
              baseLocked={used.base}
              onBase={() => save({ reference_id: c.id })}
              onEmotion={(e, on) => save({ emotion_references: { ...cur.emotion_references, [e]: on ? c.id : null } })}
            />
            <IconBtn
              icon={player.at === c.id ? 'stop' : 'play'}
              size="sm"
              label={player.at === c.id ? t('breeze.stop') : t('breeze.play')}
              disabled={isLoading || isDeleting}
              disabledReason={isDeleting ? t('breeze.deleting') : t('breeze.loading')}
              onClick={() => play(c)}
            />
            {c.source === 'user' && (
              <IconBtn icon="del" size="sm" label={t('breeze.delete')} disabled={isDeleting} disabledReason={t('breeze.deleting')} onClick={() => setAsking(c)} />
            )}
          </span>
        }
      />
    );
  };

  const packageDefault = clips.find((c) => c.default)?.id ?? null;
  const resetUses = (
    <Btn
      size="sm"
      disabled={chosen === packageDefault && !Object.keys(cur.emotion_references ?? {}).length}
      disabledReason={t('breeze.allDefault')}
      onClick={() => save({ reference_id: packageDefault, emotion_references: null })}
    >
      {t('breeze.resetUses')}
    </Btn>
  );
  const resetAdvanced = (
    <Btn
      size="sm"
      disabled={cur.temperature == null && cur.top_k == null && cur.seed == null}
      disabledReason={t('breeze.allDefault')}
      onClick={() => save({ temperature: null, top_k: null, seed: null })}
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
  const strength = cur.emotion_strength ?? defaults.emotion_strength;
  const packaged = clips.filter((c) => c.source === 'package').sort((a, b) => Number(b.default) - Number(a.default));

  return (
    <>
      <div className={styles.breeze} data-breeze-voice="">
        {error && <ErrBar message={error} actions={<IconBtn icon="close" size="sm" label={t('common:actions.close')} onClick={() => setError(null)} />} />}
        {packaged.length > 0 && (
          <div className={styles.group} role="group" aria-label={t('breeze.packageClips')}>
            <SecHead title={t('breeze.packageClips')} right={resetUses} />
            <div className={rowStyles.stack}>
              {packaged.map(clipRow)}
            </div>
          </div>
        )}
        <div className={styles.group} role="group" aria-label={t('breeze.userClips')}>
          <SecHead title={t('breeze.userClips')} />
          <div className={rowStyles.stack}>
            {clips.filter((c) => c.source === 'user').map(clipRow)}
            <SRow tone="dark"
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
                  <Btn size="sm" icon="upload" disabled={adding} onClick={() => input.current?.click()}>
                    {t('breeze.pickFile')}
                  </Btn>
                </>
              }
            />
            {picked && (
              <SRow tone="dark"
                id="breeze_upload_words"
                title={t('breeze.words')}
                desc={t('breeze.wordsDesc', { file: picked.file })}
                className={rowStyles.row}
                indent
                control={
                  <span className={styles.ctl} data-upload="">
                    <Btn
                      size="sm"
                      loading={adding}
                      disabled={!words.trim() || !(uses.base || uses.emotions.length)}
                      disabledReason={t(words.trim() ? 'breeze.usesFirst' : 'breeze.wordsFirst')}
                      onClick={() => void add()}
                    >
                      {t('breeze.add')}
                    </Btn>
                    <Btn size="sm" variant="text" disabled={adding} onClick={() => draftOf(null)}>
                      {t('breeze.cancel')}
                    </Btn>
                  </span>
                }
              >
                <span className={styles.draft} data-draft="">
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
                  <UsedFor
                    uses={uses}
                    onBase={(base) => setUses((u) => ({ ...u, base }))}
                    onEmotion={(e, on) => setUses((u) => ({ ...u, emotions: EMOTIONS.filter((x) => (x === e ? on : u.emotions.includes(x))) }))}
                  />
                </span>
              </SRow>
            )}
          </div>
        </div>
        <div className={rowStyles.stack}>
          <SRow tone="dark"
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
          <div className={rowStyles.stack} data-breeze-advanced="">
            <SRow tone="dark" id="breeze_temperature" title={t('breeze.temperature')} desc={t('breeze.temperatureDesc')} className={rowStyles.row} control={preset('temperature', 0.1, 2, 0.05, t('breeze.default'))} />
            <SRow tone="dark" id="breeze_top_k" title={t('breeze.topK')} desc={t('breeze.topKDesc')} className={rowStyles.row} control={preset('top_k', 1, 100, 1, t('breeze.default'))} />
            <SRow tone="dark" id="breeze_seed" title={t('breeze.seed')} desc={t('breeze.seedDesc')} className={rowStyles.row} control={preset('seed', 0, 2 ** 31 - 1, 1, t('breeze.seedRandom'))} />
          </div>
        </Fold>
      </div>
      {asking && (
        <Confirm
          danger
          tail="del"
          title={t('breeze.deleteTitle')}
          note={t('breeze.deleteNote', { text: spoken(asking) })}
          warning={asking.id === chosen || usesOf(asking).emotions.length ? t('breeze.deleteCurrent') : undefined}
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
