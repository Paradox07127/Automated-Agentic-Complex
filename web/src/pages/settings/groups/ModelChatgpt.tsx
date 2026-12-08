import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { chatgptCancel, chatgptLogout, chatgptSelect, chatgptStart, failure } from '../api';
import { useSettings } from '../ctx';
import { Btn } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { SetRow } from '../SetRow';
import type { WireChatgpt } from '../wire';
import styles from '../groups.module.css';

type Profile = WireChatgpt['profiles'][number];

function stateOf(p: Profile, active: boolean) {
  if (!p.connected) return <StatusLamp size="sm" state="stopped" label={i18next.t('common:status.disconnected')} />;
  if (active) return <StatusLamp size="sm" state="ok" label={p.sharing ? i18next.t('settingsGroups:chatgpt.inUseSharing') : i18next.t('settingsGroups:chatgpt.inUse')} />;
  return <StatusLamp size="sm" state="idle" label={i18next.t('common:status.connected')} />;
}

/** ChatGPT 订阅: every saved account with 使用 / 重新连接 / 退出; 添加账号 signs a new one in. */
export function ChatgptRow() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, models, reload } = useSettings();
  const gpt = models?.chatgpt;
  const profiles = gpt?.profiles ?? [];
  const active = profiles.find((p) => p.id === gpt?.active && p.connected) ?? null;
  const busy = ro || !!gpt?.pending;
  const act = (run: () => Promise<unknown>, done: string, failed: (error: string) => string) =>
    void run().then(
      () => {
        reload('models');
        model.notify({ message: done });
      },
      (e: unknown) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
    );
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
          <Btn disabled={ro} onClick={() => act(chatgptCancel, t('shared.loginCanceled'), (error) => t('shared.loginCancelFailed', { error }))}>
            {t('shared.cancelLogin')}
          </Btn>
        ) : (
          <Btn disabled={ro} onClick={() => act(() => chatgptStart(), t('chatgpt.opened'), (error) => t('shared.loginStartFailed', { error }))}>
            {profiles.length ? t('chatgpt.add') : t('chatgpt.connect')}
          </Btn>
        )
      }
    >
      {profiles.length > 0 && (
        <ul className={styles.files} aria-label={t('chatgpt.title')}>
          {profiles.map((p) => {
            const on = p.id === active?.id;
            return (
              <li key={p.id}>
                <span className={styles.t2}>{label(p)}</span>
                {p.email && <span className={styles.t3}>{p.email}</span>}
                {stateOf(p, on)}
                {!on && p.connected && (
                  <Btn disabled={busy} onClick={() => act(() => chatgptSelect(p.id), t('chatgpt.switched', { name: name(p) }), (error) => t('chatgpt.switchFailed', { error }))}>
                    {t('chatgpt.use')}
                  </Btn>
                )}
                {!p.connected && (
                  <Btn disabled={busy} onClick={() => act(() => chatgptStart(p.id), t('chatgpt.opened'), (error) => t('shared.loginStartFailed', { error }))}>
                    {t('shared.reconnect')}
                  </Btn>
                )}
                {p.connected && (
                  <Btn disabled={ro} onClick={() => act(() => chatgptLogout(p.id), t('chatgpt.signedOut', { name: name(p) }), (error) => t('shared.logoutFailed', { error }))}>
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
