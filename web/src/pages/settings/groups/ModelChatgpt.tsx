import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { chatgptCancel, chatgptLogout, chatgptSelect, chatgptStart, failure } from '../api';
import { useSettings } from '../ctx';
import { Btn, StatusTag } from '../../../ui';
import { SetRow } from '../SetRow';
import type { WireChatgpt } from '../wire';
import styles from '../groups.module.css';

type Profile = WireChatgpt['profiles'][number];

function stateOf(p: Profile, active: boolean) {
  if (!p.connected) return <StatusTag state="stopped" label={i18next.t('common:status.disconnected')} />;
  if (active) return <StatusTag state="ok" label={p.sharing ? i18next.t('settingsGroups:chatgpt.inUseSharing') : i18next.t('settingsGroups:chatgpt.inUse')} />;
  return <StatusTag state="idle" label={i18next.t('common:status.connected')} />;
}

/** ChatGPT 订阅: every saved account with 使用 / 重新连接 / 退出 while `list`; 添加账号 signs a new one in. */
export function ChatgptRow({ list = true }: { list?: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, models, reload } = useSettings();
  const gpt = models?.chatgpt;
  const profiles = gpt?.profiles ?? [];
  const active = profiles.find((p) => p.id === gpt?.active && p.connected) ?? null;
  const [acting, setActing] = useState<string | null>(null);
  const busy = ro || !!gpt?.pending || acting !== null;
  const act = (key: string, run: () => Promise<unknown>, done: string, failed: (error: string) => string) => {
    setActing(key);
    void run()
      .then(
        () => {
          reload('models');
          model.notify({ message: done });
        },
        (e: unknown) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
      )
      .finally(() => setActing((cur) => (cur === key ? null : cur)));
  };
  // agentd never removes a profile, so its place in the list is the number it was added under.
  const label = (p: Profile) => t('chatgpt.connection', { n: profiles.indexOf(p) + 1 });
  const name = (p: Profile) => p.email || label(p);

  return (
    <SetRow
      id="chatgpt"
      title={t('chatgpt.title')}
      desc={gpt?.pending ? t('shared.loginPendingBrowser') : active ? t('chatgpt.current', { name: name(active) }) : profiles.length ? t('chatgpt.pick') : t('chatgpt.notConnected')}
      control={
        gpt?.pending ? (
          <Btn loading={acting === 'cancel'} disabled={ro || acting !== null} onClick={() => act('cancel', chatgptCancel, t('shared.loginCanceled'), (error) => t('shared.loginCancelFailed', { error }))}>
            {t('shared.cancelLogin')}
          </Btn>
        ) : (
          <Btn loading={acting === 'start'} disabled={ro || acting !== null} onClick={() => act('start', () => chatgptStart(), t('chatgpt.opened'), (error) => t('shared.loginStartFailed', { error }))}>
            {profiles.length ? t('chatgpt.add') : t('chatgpt.connect')}
          </Btn>
        )
      }
    >
      {!list || profiles.length === 0 ? null : (
        <ul className={styles.files} aria-label={t('chatgpt.title')}>
          {profiles.map((p) => {
            const on = p.id === active?.id;
            return (
              <li key={p.id}>
                <span className={styles.t2}>{label(p)}</span>
                {p.email && <span className={styles.t3}>{p.email}</span>}
                {stateOf(p, on)}
                {!on && p.connected && (
                  <Btn loading={acting === `use:${p.id}`} disabled={busy} onClick={() => act(`use:${p.id}`, () => chatgptSelect(p.id), t('chatgpt.switched', { name: name(p) }), (error) => t('chatgpt.switchFailed', { error }))}>
                    {t('chatgpt.use')}
                  </Btn>
                )}
                {!p.connected && (
                  <Btn loading={acting === `reconnect:${p.id}`} disabled={busy} onClick={() => act(`reconnect:${p.id}`, () => chatgptStart(p.id), t('chatgpt.opened'), (error) => t('shared.loginStartFailed', { error }))}>
                    {t('shared.reconnect')}
                  </Btn>
                )}
                {p.connected && (
                  <Btn loading={acting === `logout:${p.id}`} disabled={ro || acting !== null} onClick={() => act(`logout:${p.id}`, () => chatgptLogout(p.id), t('chatgpt.signedOut', { name: name(p) }), (error) => t('shared.logoutFailed', { error }))}>
                    {t('chatgpt.signOut')}
                  </Btn>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SetRow>
  );
}
