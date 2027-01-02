import { useRef, useState, type KeyboardEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, get, patch, post, seg } from '../../bridge/agentd';
import type { CharacterStickersResponse, CharacterStickerSavedResponse } from '../../bridge/agentd-routes.generated';
import type { CharacterEntry } from '../../bridge/character';
import { ROSTER_KEY } from '../../data/roster';
import { useSavedSettings } from '../../data/settings';
import { explain } from '../../domain/errorText';
import type { Toast } from '../../shell/feedback';
import { Btn, ReadIssue, SecHead, Skel, SRow } from '../../ui';
import rowStyles from '../../ui/PaneRow.module.css';
import styles from './StickerPane.module.css';

type StickerItem = CharacterStickersResponse['stickers'][number];

const MAX_SIDE = 240;
const MAX_MEANS = 120;
const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';

const stickersKey = (character: string) => ['character', 'stickers', character];

/** Resizes an image file to fit inside MAX_SIDE×MAX_SIDE, preserving aspect ratio and alpha, as WebP base64. */
async function toWebpBase64(file: File): Promise<{ dataUrl: string; base64: string } | null> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/webp', 0.9);
    const [, base64 = ''] = dataUrl.split(',');
    return base64 ? { dataUrl, base64 } : null;
  } finally {
    bitmap.close();
  }
}

export interface StickerPaneProps {
  character: string;
  name: string;
  stickers?: CharacterEntry['stickers'];
  toast: Toast;
}

/** Per-character stickers: upload custom ones with names/meanings, and inspect built-in and shared ones. */
export function StickerPane({ character, name, stickers, toast }: StickerPaneProps) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const q = useQuery({
    queryKey: stickersKey(character),
    queryFn: () => get<CharacterStickersResponse>(`/characters/${seg(character)}/stickers`),
    enabled: character !== '',
  });
  const saved = useSavedSettings().data;
  const fanOff = saved !== undefined && saved['beh.fanStickers'] === false;

  const [pending, setPending] = useState<{ preview: string; base64: string; means: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<{ id: string; means: string } | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: stickersKey(character) });
    void qc.invalidateQueries({ queryKey: ROSTER_KEY });
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const encoded = await toWebpBase64(file);
    if (!encoded) {
      toast(t('stickers.unreadable'), { severity: 'danger' });
      return;
    }
    const baseName = file.name.replace(/\.[^.]+$/, '').trim().slice(0, MAX_MEANS);
    setPending({ preview: encoded.dataUrl, base64: encoded.base64, means: baseName });
  };

  const saveNew = async () => {
    if (!pending || saving) return;
    const means = pending.means.trim();
    if (!means) return;
    setSaving(true);
    try {
      await post<CharacterStickerSavedResponse>(`/characters/${seg(character)}/stickers`, {
        means,
        image_base64: pending.base64,
      });
      setPending(null);
      refresh();
      toast(t('stickers.added'));
    } catch (e) {
      toast(t('stickers.saveFailed', { reason: explain(e).text }), { severity: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  const saveRename = async () => {
    if (!editing || saving) return;
    const means = editing.means.trim();
    if (!means) return;
    setSaving(true);
    try {
      await patch<CharacterStickerSavedResponse>(`/characters/${seg(character)}/stickers/${seg(editing.id)}`, { means });
      setEditing(null);
      refresh();
      toast(t('stickers.updated'));
    } catch (e) {
      toast(t('stickers.saveFailed', { reason: explain(e).text }), { severity: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  const remove = async (item: StickerItem) => {
    if (saving) return;
    setSaving(true);
    try {
      await del(`/characters/${seg(character)}/stickers/${seg(item.name)}`);
      refresh();
      toast(t('stickers.removed'));
    } catch (e) {
      toast(t('stickers.removeFailed', { reason: explain(e).text }), { severity: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  const draftKey = (onSave: () => Promise<void>, onCancel: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void onSave();
    } else if (e.key === 'Escape' && !saving) {
      e.preventDefault();
      onCancel();
    }
  };

  if (!q.data) {
    return (
      <>
        <ReadIssue q={q} what={t('stickers.title')} />
        <Skel rows={4} still={q.isError} />
      </>
    );
  }

  const all = q.data.stickers;
  const mine = all.filter((s) => s.source === 'user');
  const own = all.filter((s) => s.source === 'package');
  const shared = all.filter((s) => s.source === 'shared');
  const srcOf = (id: string) => stickers?.[id]?.src;

  return (
    <section className={styles.pane} aria-label={t('stickers.title')} data-sticker-pane="">
      <input
        ref={fileRef}
        type="file"
        accept={ACCEPT}
        className={styles.file}
        aria-label={t('stickers.upload')}
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = '';
          void onFile(picked);
        }}
      />

      <div className={rowStyles.stack}>
        <SecHead
          title={t('stickers.userTitle')}
          right={
            <Btn size="sm" icon="plus" disabled={saving} onClick={() => fileRef.current?.click()}>
              {t('stickers.upload')}
            </Btn>
          }
        />

        {pending && (
          <div className={styles.draft} data-sticker-draft="">
            <img className={styles.preview} src={pending.preview} alt="" />
            <div className={styles.draftBody}>
              <input
                className={styles.input}
                aria-label={t('stickers.meansLabel')}
                placeholder={t('stickers.meansPlaceholder')}
                maxLength={MAX_MEANS}
                value={pending.means}
                autoFocus
                disabled={saving}
                onChange={(e) => setPending({ ...pending, means: e.target.value })}
                onKeyDown={draftKey(saveNew, () => setPending(null))}
              />
              <div className={styles.draftBtns}>
                <Btn size="sm" variant="primary" loading={saving} disabled={!pending.means.trim()} onClick={() => void saveNew()}>
                  {t('common:actions.save')}
                </Btn>
                <Btn size="sm" variant="secondary" disabled={saving} onClick={() => setPending(null)}>
                  {t('common:actions.cancel')}
                </Btn>
              </div>
            </div>
          </div>
        )}

        {mine.length === 0 ? (
          <p className={styles.hint}>{t('stickers.userEmpty', { name })}</p>
        ) : (
          mine.map((item) => {
            const isEditing = editing?.id === item.name;
            const src = srcOf(item.name);
            if (isEditing) {
              return (
                <div key={item.name} className={styles.draft} data-sticker-row={item.name}>
                  {src && <img className={styles.preview} src={src} alt={item.means} draggable={false} />}
                  <div className={styles.draftBody}>
                    <input
                      className={styles.input}
                      aria-label={t('stickers.meansLabel')}
                      maxLength={MAX_MEANS}
                      value={editing.means}
                      autoFocus
                      disabled={saving}
                      onChange={(e) => setEditing({ ...editing, means: e.target.value })}
                      onKeyDown={draftKey(saveRename, () => setEditing(null))}
                    />
                    <div className={styles.draftBtns}>
                      <Btn size="sm" variant="primary" loading={saving} disabled={!editing.means.trim()} onClick={() => void saveRename()}>
                        {t('common:actions.save')}
                      </Btn>
                      <Btn size="sm" variant="secondary" disabled={saving} onClick={() => setEditing(null)}>
                        {t('common:actions.cancel')}
                      </Btn>
                    </div>
                  </div>
                </div>
              );
            }
            return (
              <SRow
                key={item.name}
                id={`sticker_${item.name}`}
                tone="dark"
                className={`${rowStyles.row} ${styles.row}`}
                data-sticker-row={item.name}
                title={item.means}
                lead={src ? <img className={styles.thumb} src={src} alt={item.means} draggable={false} /> : undefined}
                control={
                  <div className={styles.draftBtns}>
                    <Btn size="sm" variant="secondary" disabled={saving} onClick={() => setEditing({ id: item.name, means: item.means })}>
                      {t('stickers.edit')}
                    </Btn>
                    <Btn size="sm" variant="danger" disabled={saving} onClick={() => void remove(item)}>
                      {t('common:actions.delete')}
                    </Btn>
                  </div>
                }
              />
            );
          })
        )}
      </div>

      {own.length > 0 && (
        <div className={rowStyles.stack}>
          <SecHead title={t('stickers.packageTitle')} />
          {fanOff && <p className={styles.hint}>{t('stickers.fanHidden')}</p>}
          <div className={styles.grid}>
            {own.map((item) => {
              const src = srcOf(item.name);
              const hidden = fanOff && item.fan;
              return (
                <div key={item.name} className={styles.cell} data-dim={hidden || undefined} title={item.means}>
                  {src && <img src={src} alt={item.means} draggable={false} />}
                  {item.fan && <span className={styles.badge}>{t('stickers.fanBadge')}</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {shared.length > 0 && (
        <div className={rowStyles.stack}>
          <SecHead title={t('stickers.sharedTitle')} />
          <div className={styles.grid}>
            {shared.map((item) => {
              const src = srcOf(item.name);
              return (
                <div key={item.name} className={styles.cell} title={item.means}>
                  {src && <img src={src} alt={item.means} draggable={false} />}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
