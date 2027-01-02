import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { forgetPilot, removeBot, saveBot } from '../../../bridge/agentd';
import type { BotSaveRequestRequest, PilotsResponse } from '../../../bridge/agentd-routes.generated';
import { usePilots } from '../../../data/pilots';
import { Btn, Dialog, Field, Menu, SRow } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { failure } from '../api';
import { cleanApiUrl, cleanModelId, cleanSecret, pasteCleaned } from '../cleanInput';
import { useSettings } from '../ctx';
import styles from './Pilots.module.css';

type Bot = PilotsResponse['bots'][number];
type Kind = Bot['kind'];
const EXAMPLE: Record<Kind, string> = { onebot: 'ws://127.0.0.1:6199/ws', chat: 'http://127.0.0.1:8642/v1' };

/** Whom a saved key was given to: agentd removes it when this changes (piloting/bots.py, service). */
const service = (kind: Kind, url: string) => (URL.canParse(url) ? `${kind} ${new URL(url).protocol}${new URL(url).host}` : null);

/** 外部智能体接入: the user's bots, the programs that may drive her unasked, and who drives her now. */
export function PilotRows() {
  const { t } = useTranslation(['settingsGroups', 'common', 'surfaces']);
  const { model, agentdOff } = useSettings();
  const { pilots, hidden, error, put, back, drive } = usePilots(!agentdOff);
  const [editing, setEditing] = useState<Bot | 'new' | null>(null);
  const failed = (e: unknown) => model.notify({ message: failure(e).text, severity: 'danger' });
  /** agentd's list after the bot `id` changed: why it last could not connect no longer holds. */
  const changed = (id: string | undefined, now: PilotsResponse) => {
    void put(now);
    if (drive.variables === id) drive.reset();
  };
  const { bots = [], allowed = [], driving = null } = pilots ?? {};
  const others = [...new Set([...allowed, ...(driving !== null && !bots.some((b) => b.name === driving) ? [driving] : [])])];
  const takeBack = <Btn size="sm" loading={back.isPending} onClick={() => back.mutate(undefined, { onError: failed })}>{t('pilots.takeBack')}</Btn>;
  return (
    <>
      {bots.map((bot) => {
        const refused = drive.variables === bot.id && drive.data?.reason;
        const now = driving === bot.name;
        return (
          <SRow
            key={bot.id}
            id={`bot-${bot.id}`}
            data-keep-description
            title={bot.name}
            desc={now ? t('pilots.driving') : refused ? t(`pilots.why.${refused}`) : bot.url}
            descTone={now ? 'ok' : refused ? 'bad' : undefined}
            control={
              <>
                {now ? takeBack : <Btn size="sm" loading={drive.isPending && drive.variables === bot.id} disabled={drive.isPending || hidden} disabledReason={hidden ? t('pilots.why.hidden') : undefined} onClick={() => drive.mutate(bot.id, { onError: failed })}>{t('pilots.drive')}</Btn>}
                <Menu
                  look="dots"
                  align="right"
                  label={t('pilots.more', { name: bot.name })}
                  items={[
                    { kind: 'item', label: t('pilots.edit'), onSelect: () => setEditing(bot) },
                    { kind: 'item', label: t('common:actions.remove'), danger: true, onSelect: () => model.ask({
                      title: t('pilots.removeTitle', { name: bot.name }), danger: true, alarm: t('pilots.removeWarning'), confirmLabel: t('common:actions.remove'),
                      onConfirm: () => removeBot(bot.id).then((left) => changed(bot.id, left), failed),
                    }) },
                  ]}
                />
              </>
            }
          />
        );
      })}
      {others.map((name) => (
        <SRow
          key={name}
          id={`pilot-${name}`}
          data-keep-description
          title={name}
          desc={driving === name ? t('pilots.driving') : t('pilots.always')}
          descTone={driving === name ? 'ok' : undefined}
          control={
            <>
              {driving === name && takeBack}
              {allowed.includes(name) && <Btn size="sm" variant="danger" tail="del" onClick={(e) => e.detail < 2 && void forgetPilot(name).then(put, failed)}>{t('common:actions.remove')}</Btn>}
            </>
          }
        />
      ))}
      <SRow
        id="bot-add"
        data-keep-description
        title={t('pilots.add')}
        desc={error ? failure(error).text : t('pilots.addDesc')}
        descTone={error ? 'bad' : undefined}
        control={<Btn size="sm" disabled={!pilots} onClick={() => setEditing('new')}>{t('pilots.addKey')}</Btn>}
      />
      {editing !== null && <BotDialog bot={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={changed} />}
    </>
  );
}

function BotDialog({ bot, onClose, onSaved }: { bot: Bot | null; onClose: () => void; onSaved: (id: string | undefined, now: PilotsResponse) => void }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const [kind, setKind] = useState<Kind>(bot?.kind ?? 'onebot');
  const [name, setName] = useState(bot?.name ?? '');
  const [url, setUrl] = useState(bot?.url ?? '');
  const [key, setKey] = useState('');
  const [model, setModel] = useState(bot?.model ?? '');
  const [user, setUser] = useState(bot?.user_id == null ? '' : String(bot.user_id));
  const userNum = user === '' ? null : Number(user);
  const userBad = kind === 'onebot' && userNum !== null && (!Number.isSafeInteger(userNum) || userNum < 1);
  const keyKept = bot?.has_key && service(kind, url) === service(bot.kind, bot.url);
  const save = useMutation({
    mutationFn: (body: BotSaveRequestRequest) => saveBot(body),
    onSuccess: (now) => onSaved(bot?.id, now),
    // The cache would hold the key.
    gcTime: 0,
  });
  const go = () => {
    const cleanedKey = cleanSecret(key);
    save.mutate({
      ...(bot && { id: bot.id }),
      name: name.trim(),
      kind,
      url: cleanApiUrl(url, kind === 'onebot' ? 'onebot' : 'chat'),
      ...(kind === 'chat' ? { model: cleanModelId(model) } : { user_id: user === '' ? null : Number(user) }),
      ...(cleanedKey && { key: cleanedKey }),
    }, { onSuccess: onClose }); // on the call, which a dialog closed meanwhile does not run
  };
  return (
    <Dialog
      open
      title={t(bot ? 'pilots.editTitle' : 'pilots.add')}
      onClose={onClose}
      footer={
        <>
          <Btn variant="secondary" tail="close" onClick={onClose}>{t('common:actions.cancel')}</Btn>
          <Btn variant="primary" loading={save.isPending} disabled={!name.trim() || !url.trim() || userBad} onClick={go}>{t('common:actions.save')}</Btn>
        </>
      }
    >
      <fieldset className={styles.form} disabled={save.isPending}>
        <SRow id="bot-kind" data-keep-description title={t('pilots.kindLabel')} desc={t(`pilots.kindDesc.${kind}`)}
          control={<GameSeg label={t('pilots.kindLabel')} value={kind} width="auto" options={(['onebot', 'chat'] as const).map((k) => ({ value: k, label: t(`pilots.kind.${k}`) }))} onChange={(k) => setKind(k as Kind)} />} />
        <SRow id="bot-name" title={t('pilots.name')} control={<span className={styles.field}><Field label={t('pilots.name')} value={name} maxLength={40} onChange={setName} /></span>} />
        <SRow id="bot-url" title={t('pilots.url')} control={<span className={styles.field}><Field label={t('pilots.url')} value={url} placeholder={EXAMPLE[kind]} spellCheck={false} autoCapitalize="off" autoCorrect="off" onPaste={(e) => pasteCleaned(e, url, (v) => cleanApiUrl(v, kind === 'onebot' ? 'onebot' : 'chat'), setUrl)} onChange={setUrl} /></span>} />
        <SRow id="bot-key" title={t('pilots.key')}
          control={<span className={styles.field}><Field type="password" label={t('pilots.key')} value={key} placeholder={keyKept ? t('pilots.keyKept') : undefined} spellCheck={false} autoCapitalize="off" autoCorrect="off" onPaste={(e) => pasteCleaned(e, key, cleanSecret, setKey)} onChange={setKey} /></span>} />
        {kind === 'chat'
          ? <SRow id="bot-model" title={t('pilots.model')} tip={t('pilots.modelDesc')} control={<span className={styles.field}><Field label={t('pilots.model')} value={model} spellCheck={false} autoCapitalize="off" autoCorrect="off" onPaste={(e) => pasteCleaned(e, model, cleanModelId, setModel)} onChange={setModel} /></span>} />
          : <SRow id="bot-user" title={t('pilots.user')} tip={t('pilots.userDesc')} control={<span className={styles.field}><Field label={t('pilots.user')} inputMode="numeric" value={user} placeholder="1002" invalid={userBad} error={t('pilots.userOutOfRange')} onChange={(typed) => setUser(typed.replace(/\D/g, ''))} /></span>} />}
        {save.error && <p className={styles.failed} role="alert">{failure(save.error).text}</p>}
      </fieldset>
    </Dialog>
  );
}
