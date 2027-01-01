import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import { settled } from '../../shell/toast';
import { motionImportReason } from '../../features/character/labels';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import { useMotionLibrary } from '../../features/character/useMotionLibrary';
import { Btn, Empty, IconBtn, Pill, ReadIssue, SecHead } from '../../ui';
import { DarkRow, GameSeg } from '../../ui/game';
import type { MotionsLibraryItemResponse } from '../../bridge/agentd-routes.generated';
import { forgetHerMotion, herMotionReason, keepHerMotion, nameHerMotion, readHerMotions } from './api';
import { failed } from './operatorScene';
import { go } from './Side';
import styles from './HerMotions.module.css';

interface HerMotionsProps {
  character: string;
  stamp: number;
  toast: Toast;
  selected: string | null;
  onSelect: (m: { id: string; seconds: number; prompt: string } | null) => void;
  /** Shows an imported one in the motion library, which plays it. */
  onTable: (id: string) => void;
  /** Why both plug-ins that make motions are off: agentd then refuses to play or add one. */
  off?: string | undefined;
}

type View = 'kept' | 'recent' | 'imported';

/** Every motion the user or she added, one row each; the dances are on their own page. */
export function HerMotions(p: HerMotionsProps) {
  const { t } = useTranslation(['character', 'common']);
  const selected = useRef(p.selected);
  selected.current = p.selected;
  const list = useQuery({
    queryKey: ['character', 'her-motions', p.character],
    // `pick`: the pick when the read went out; only a read sent after it can tell that it is gone.
    queryFn: async () => ({ pick: selected.current, ...(await readHerMotions()) }),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
  const again = () => void list.refetch();
  useEffect(again, [p.stamp]);
  const [dialog, setDialog] = useState<MotionEdit | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // null: the first group that has any.
  const [view, setView] = useState<View | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  // The row whose keys show; one that cannot play opens too, to be deleted.
  const [open, setOpen] = useState<string | null>(null);
  const library = useMotionLibrary(p.character);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  // agentd lets an old recent one go and says nothing: the bar must not keep playing it.
  const lost = list.data != null && p.selected != null && list.data.pick === p.selected && !list.data.rows.some((m) => m.id === p.selected);
  useEffect(() => {
    if (lost) p.onSelect(null);
  }, [lost]);

  const show = (m: MotionsLibraryItemResponse) => {
    p.onSelect({ id: m.id, seconds: m.length_s, prompt: m.title });
    void getBridge().avatar.preview.playGenerated(m.id).catch((e: unknown) => {
      failed(t('generate.play'), p.toast)(e);
      again();
    });
  };
  const rowOf = (key: 'keep' | 'unkeep' | 'remove' | 'rename' | 'add', id: string) => `motion:${key === 'unkeep' ? 'keep' : key}:${id}`;
  const fail = (key: Parameters<typeof rowOf>[0], reason: string, id: string) => p.toast(t(`herMotions.failed.${key}`, { reason }), { severity: 'danger', about: [rowOf(key, id)] });
  const over = (id: string) => () => {
    setBusyId((cur) => (cur === id ? null : cur));
    again();
  };
  const keep = (m: MotionsLibraryItemResponse) => {
    setBusyId(m.id);
    void keepHerMotion(m.id, !m.kept).then(() => settled([rowOf('keep', m.id)]), (e: unknown) => fail(m.kept ? 'unkeep' : 'keep', herMotionReason(e), m.id)).finally(over(m.id));
  };
  const add = (m: MotionsLibraryItemResponse) => {
    setAddingId(m.id);
    void getBridge().character.addHerMotion(p.character, m.id, m.title).then((r) => {
      if (!r.ok) return fail('add', motionImportReason(r.reason, r.detail), m.id);
      settled([rowOf('add', m.id)]);
      p.toast(t('herMotions.added', { title: r.action.title }));
      library.refresh();
    }, (e: unknown) => fail('add', herMotionReason(e), m.id)).finally(() => setAddingId(null));
  };
  /** Opens 动作编排 asking for its occasion, once it is in her table. */
  const putInto = async (m: MotionsLibraryItemResponse) => {
    if (m.action !== null) return go({ pane: 'chain', sel: m.action });
    setAddingId(m.id);
    try {
      const r = await getBridge().character.addHerMotion(p.character, m.id, m.title);
      if (!r.ok) return fail('add', motionImportReason(r.reason, r.detail), m.id);
      settled([rowOf('add', m.id)]);
      library.refresh();
      if (here.current) go({ pane: 'chain', sel: r.action.id });
    } catch (e) {
      fail('add', herMotionReason(e), m.id);
    } finally {
      setAddingId(null);
    }
  };
  const drop = (id: string) => {
    setBusyId(id);
    void forgetHerMotion(id).then(() => {
      settled([rowOf('remove', id)]);
      if (id === selected.current) p.onSelect(null);
    }, (e: unknown) => fail('remove', herMotionReason(e), id)).finally(over(id));
  };

  const rename = (id: string, title: string) => {
    setBusyId(id);
    void nameHerMotion(id, title).then(() => settled([rowOf('rename', id)]), (e: unknown) => fail('rename', herMotionReason(e), id)).finally(over(id));
  };

  const rows = list.data?.rows ?? [];
  const tabled = new Set(rows.map((m) => m.action));
  // agentd lets go of neither: one in her table counts with the kept ones.
  const kept = rows.filter((m) => m.kept || m.action !== null);
  const recent = rows.filter((m) => !m.kept && m.action === null);
  const imported = Object.values(library.byId).filter((m) => !tabled.has(m.id));
  const pick = rows.find((m) => m.id === p.selected);
  if (pick && p.selected !== seen) {
    setSeen(p.selected);
    setOpen(p.selected);
    setView(recent.includes(pick) ? 'recent' : 'kept');
  }
  const count: Record<View, number> = { kept: kept.length, recent: recent.length, imported: imported.length };
  const VIEWS = ['kept', 'recent', 'imported'] as const;
  const at = view !== null && count[view] > 0 ? view : (VIEWS.find((v) => count[v] > 0) ?? 'recent');
  const total = kept.length + recent.length + imported.length;
  const offFor = (m: MotionsLibraryItemResponse) => p.off ?? (m.playable ? undefined : t('herMotions.oldBody'));
  const groups = [
    { value: 'kept', label: `${t('herMotions.kept')} ${kept.length}`, disabled: kept.length === 0 },
    { value: 'recent', label: `${t('herMotions.recent')} ${recent.length}/${list.data?.recentLimit ?? 0}`, disabled: recent.length === 0 },
    ...(imported.length > 0 ? [{ value: 'imported', label: `${t('herMotions.imported')} ${imported.length}` }] : []),
  ];
  const sub = (...parts: (string | false)[]) => parts.filter(Boolean).join(' │ ');
  const seconds = (s: number) => t('generate.seconds', { seconds: s.toFixed(1) });
  /** Rename and delete, on her own row and on an imported one alike. */
  const keys = (id: string, title: string, off: boolean, why?: string): ReactNode => (
    <>
      <Btn size="sm" disabled={off || why !== undefined} disabledReason={why} onClick={() => setDialog({ kind: 'rename', id, title })}>
        {t('importPane.rename')}
      </Btn>
      <IconBtn icon="del" size="sm" label={t('common:actions.delete')} disabled={off || why !== undefined} disabledReason={why} onClick={() => setDialog({ kind: 'remove', id })} />
    </>
  );
  const editing = dialog && rows.find((m) => m.id === dialog.id);
  // What is in her table is changed there and in her library at once, by the shell; the rest is agentd's alone.
  const edits = !editing || editing.action !== null
    ? { rename: (id: string, title: string) => library.rename(editing?.action ?? id, title), remove: (id: string) => library.remove(editing?.action ?? id) }
    : { rename, remove: drop };
  return (
    <section className={styles.her} aria-label={t('herMotions.title')} data-her-motions="">
      <SecHead
        title={t('herMotions.title')}
        right={total > 0 && <GameSeg label={t('herMotions.group')} options={groups} value={at} onChange={(v) => setView(v as View)} />}
      />
      <ReadIssue q={list} what={t('herMotions.title')} />
      {!list.data ? null : total === 0 ? (
        <Empty size="compact" title={t('herMotions.empty')} />
      ) : (
        <div className={styles.list} role="list" aria-label={t(`herMotions.${at}`)}>
          {at === 'imported' && imported.map((m) => (
            <div key={m.id} role="listitem" data-her-motion={m.id} data-source="imported">
              <DarkRow
                compact
                title={<span className={styles.name}>{m.title}</span>}
                sub={sub(t('herMotions.imported'), seconds(m.durationS), t('herMotions.inTable'))}
                onPress={() => p.onTable(m.id)}
                end={keys(m.id, m.title, library.busy)}
              />
            </div>
          ))}
          {at !== 'imported' && (at === 'kept' ? kept : recent).map((m) => (
            <div key={m.id} role="listitem" data-her-motion={m.id} data-source={m.source} data-kept={m.kept || undefined}>
              <DarkRow
                compact
                title={<span className={styles.name} title={m.prompt}>{m.title}</span>}
                tag={m.checks.length > 0 && <Pill tone="warn">{t('herMotions.odd')}</Pill>}
                sub={sub(t(`herMotions.source.${m.source}`), seconds(m.length_s), m.action !== null && t('herMotions.inTable'), !m.playable && t('herMotions.oldBody'))}
                selected={open === m.id}
                onPress={() => {
                  setOpen(m.id);
                  if (offFor(m) == null) show(m);
                }}
              />
              {open === m.id && (
                <div className={styles.keys}>
                  {m.kept && m.action === null && (
                    <Btn size="sm" loading={addingId === m.id} disabled={offFor(m) != null || addingId != null || busyId === m.id} disabledReason={offFor(m) ?? (addingId != null ? t('herMotions.adding') : undefined)} onClick={() => add(m)}>
                      {t('herMotions.addToTable')}
                    </Btn>
                  )}
                  <Btn size="sm" disabled={offFor(m) != null || addingId != null || busyId === m.id} disabledReason={offFor(m) ?? (addingId != null ? t('herMotions.adding') : undefined)} onClick={() => void putInto(m)}>
                    {t('herMotions.putInto')}
                  </Btn>
                  <IconBtn icon="star" size="sm" label={m.kept ? t('herMotions.unkeep') : t('herMotions.keep')} pressed={m.kept} disabled={!m.playable || busyId === m.id || addingId === m.id} disabledReason={!m.playable ? t('herMotions.oldBody') : addingId === m.id ? t('herMotions.adding') : undefined} onClick={() => keep(m)} />
                  {keys(m.id, m.title, busyId === m.id || (m.action !== null && library.busy), addingId === m.id ? t('herMotions.adding') : undefined)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {dialog && (
        <MotionEditDialog
          edit={dialog}
          removeNote={t(!editing ? 'importPane.removeNote' : editing.action !== null ? 'herMotions.removeBothNote' : 'herMotions.removeNote')}
          onEdit={setDialog}
          library={edits}
        />
      )}
    </section>
  );
}
