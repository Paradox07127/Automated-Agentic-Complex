// 角色页 动作 →「生成」under the try block: 角色的动作, the motions she made from chat, while idle or from the user's words, as 收藏
// (kept) and 最近 (the newest not-kept ones agentd holds a slot for), one of the two shown. A row selects it for the bar's 桌面预览
// and plays it on the live preview; its keys keep it or delete it, and a kept one joins the 动作库, where 编排 can use it.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import { motionImportReason } from '../../features/character/labels';
import { Btn, Dialog, Empty, ErrBar, IconBtn, SecHead } from '../../ui';
import { DarkRow, GameSeg } from '../../ui/game';
import { forgetHerMotion, herMotionReason, keepHerMotion, readHerMotions, type HerMotion } from './api';
import { failed } from './operatorScene';
import styles from './HerMotions.module.css';

interface HerMotionsProps {
  /** The character the page shows; another one reads her list anew. */
  character: string;
  /** Changes after a try made a motion, which joins the list, or after the desktop played one. */
  stamp: number;
  toast: Toast;
  /** The motion the bar's 桌面预览 plays. */
  selected: string | null;
  /** null: the picked motion was deleted. */
  onSelect: (m: { id: string; seconds: number; prompt: string } | null) => void;
  /** Why 动作生成 is off: agentd then lists and deletes her motions but refuses to play, keep or add one. */
  off?: string;
}

type Read = { rows: HerMotion[]; recentLimit: number } | { error: string } | null;

export function HerMotions(p: HerMotionsProps) {
  const { t } = useTranslation(['character', 'common']);
  // `pick`: the pick when the read went out; only a read sent after it can tell that it is gone.
  const [read, setRead] = useState<{ character: string; read: Read; pick?: string | null }>({ character: p.character, read: null });
  // The pick now, for answers that come back after the user picked again.
  const selected = useRef(p.selected);
  selected.current = p.selected;
  const [reads, setReads] = useState(0);
  const [removing, setRemoving] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // null: 收藏 while it has any, else 最近.
  const [view, setView] = useState<'kept' | 'recent' | null>(null);
  // The pick whose group was last shown.
  const [seen, setSeen] = useState<string | null>(null);
  const qc = useQueryClient();
  useEffect(() => {
    // Only the newest read lands: an older one may answer after it.
    let on = true;
    const character = p.character;
    const pick = selected.current;
    readHerMotions().then(
      (r) => on && setRead({ character, read: r, pick }),
      (e: unknown) => on && setRead({ character, read: { error: herMotionReason(e) } }),
    );
    return () => {
      on = false;
    };
  }, [p.character, p.stamp, reads]);
  const again = () => setReads((n) => n + 1);
  const now = read.character === p.character ? read.read : null;
  // agentd lets an old recent one go and says nothing: the bar must not keep playing it.
  const lost = now != null && 'rows' in now && p.selected != null && read.pick === p.selected && !now.rows.some((m) => m.id === p.selected);
  useEffect(() => {
    if (lost) p.onSelect(null);
  }, [lost]);

  const show = (m: HerMotion) => {
    p.onSelect({ id: m.id, seconds: m.seconds, prompt: m.prompt });
    // agentd drops an old recent one as she makes new ones, and says nothing: a failed play reads the list again.
    void getBridge().avatar.preview.playGenerated(m.id).catch((e: unknown) => {
      failed(t('generate.play'), p.toast)(e);
      again();
    });
  };
  const fail = (key: 'keep' | 'unkeep' | 'remove', reason: string) => p.toast(t(`herMotions.failed.${key}`, { reason }), { severity: 'danger' });
  const keep = (m: HerMotion) => {
    setBusyId(m.id);
    void keepHerMotion(m.id, !m.kept).then(
      () => {
        setBusyId((cur) => (cur === m.id ? null : cur));
        again();
      },
      (e: unknown) => {
        setBusyId((cur) => (cur === m.id ? null : cur));
        fail(m.kept ? 'unkeep' : 'keep', herMotionReason(e));
        again();
      },
    );
  };
  const add = (m: HerMotion) => {
    setAddingId(m.id);
    void getBridge().character.addHerMotion(p.character, m.id, m.prompt).then((r) => {
      setAddingId(null);
      if (!r.ok) {
        p.toast(t('herMotions.failed.add', { reason: motionImportReason(r.reason, r.detail) }), { severity: 'danger' });
        return;
      }
      p.toast(t('herMotions.added', { title: r.action.title }));
      // Her rebuilt pack: the 动作表 and 编排 read it again.
      for (const key of ['motions', 'importedMotions', 'motion-graph', 'motion-groups']) void qc.invalidateQueries({ queryKey: ['character', key] });
    }, (e: unknown) => {
      setAddingId(null);
      p.toast(t('herMotions.failed.add', { reason: herMotionReason(e) }), { severity: 'danger' });
    });
  };
  const remove = (id: string) => {
    setRemoving(null);
    setBusyId(id);
    void forgetHerMotion(id).then(() => {
      setBusyId((cur) => (cur === id ? null : cur));
      if (id === selected.current) p.onSelect(null);
      again();
    }, (e: unknown) => {
      setBusyId((cur) => (cur === id ? null : cur));
      fail('remove', herMotionReason(e));
      again();
    });
  };

  const rows = now && 'rows' in now ? now.rows : [];
  const kept = rows.filter((m) => m.kept);
  const recent = rows.filter((m) => !m.kept);
  // A pick made elsewhere (a fresh try) shows its group once the list holds it.
  const pick = rows.find((m) => m.id === p.selected);
  if (pick && p.selected !== seen) {
    setSeen(p.selected);
    setView(pick.kept ? 'kept' : 'recent');
  }
  // An empty group is not offered: the other one shows.
  const at = kept.length === 0 ? 'recent' : recent.length === 0 ? 'kept' : (view ?? 'kept');
  // Newest first as agentd sends them.
  const shown = at === 'kept' ? kept : recent;
  const groups = [
    { value: 'kept', label: `${t('herMotions.kept')} ${kept.length}`, disabled: kept.length === 0 },
    { value: 'recent', label: `${t('herMotions.recent')} ${recent.length}/${now && 'rows' in now ? now.recentLimit : 0}`, disabled: recent.length === 0 },
  ];
  const name = at === 'kept' ? t('herMotions.kept') : t('herMotions.recent');
  return (
    <section className={styles.her} aria-label={t('herMotions.title')} data-her-motions="">
      <SecHead
        title={t('herMotions.title')}
        {...(rows.length > 0 ? { right: <GameSeg label={t('herMotions.group')} options={groups} value={at} onChange={(v) => setView(v as 'kept' | 'recent')} /> } : {})}
      />
      {now === null ? null : 'error' in now ? (
        <ErrBar message={t('herMotions.readFailed', { error: now.error })} onRetry={again} />
      ) : rows.length === 0 ? (
        <Empty size="compact" title={t('herMotions.empty')} />
      ) : (
        <div className={styles.list} role="list" aria-label={name}>
          {shown.map((m) => (
            <div key={m.id} role="listitem" data-her-motion={m.id} data-source={m.source} data-kept={m.kept || undefined}>
              <DarkRow
                compact
                title={<span title={m.prompt}>{m.prompt}</span>}
                sub={`${t(`herMotions.source.${m.source}`)} │ ${t('generate.seconds', { seconds: m.seconds.toFixed(1) })}`}
                selected={p.selected === m.id}
                {...(p.off == null ? { onPress: () => show(m) } : {})}
                end={
                  <>
                    {m.kept && (
                      <Btn size="sm" loading={addingId === m.id} disabled={p.off != null || addingId != null || busyId === m.id} {...(p.off != null ? { disabledReason: p.off } : addingId != null ? { disabledReason: t('herMotions.adding') } : {})} onClick={() => add(m)}>
                        {t('herMotions.addToTable')}
                      </Btn>
                    )}
                    <IconBtn icon="star" size="sm" label={m.kept ? t('herMotions.unkeep') : t('herMotions.keep')} pressed={m.kept} disabled={p.off != null || busyId === m.id} {...(p.off != null ? { disabledReason: p.off } : {})} onClick={() => keep(m)} />
                    <IconBtn icon="del" size="sm" label={t('common:actions.delete')} disabled={busyId === m.id} onClick={() => setRemoving(m.id)} />
                  </>
                }
              />
            </div>
          ))}
        </div>
      )}
      {removing !== null && (
        <Dialog
          open
          danger
          title={t('herMotions.remove')}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Btn variant="secondary" tail="close" onClick={() => setRemoving(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn variant="danger" tail="del" onClick={() => remove(removing)}>
                {t('common:actions.delete')}
              </Btn>
            </>
          }
        >
          <p>{t('herMotions.removeNote')}</p>
        </Dialog>
      )}
    </section>
  );
}
