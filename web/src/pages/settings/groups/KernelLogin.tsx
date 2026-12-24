import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from '../../../ui';
import { failure, loginCancel, loginLogout, loginStart } from '../api';
import { useSettings, type Reloadable } from '../ctx';
import { runtimeError } from '../../../domain/runtimeError';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import engine from './Engine.module.css';

type Method = { id?: string; name?: string };

export function useSignInAct(reloadKey: Reloadable) {
  const { model, reload } = useSettings();
  const [acting, setActing] = useState<string | null>(null);
  const act = (key: string, run: () => Promise<unknown>, done: string, failed: (error: string) => string) => {
    setActing(key);
    void run()
      .then(
        () => {
          reload(reloadKey);
          model.notify({ message: done });
        },
        (e: unknown) => model.notify({ message: failed(failure(e).text), severity: 'danger' }),
      )
      .finally(() => setActing((cur) => (cur === key ? null : cur)));
  };
  return { acting, act };
}

/** `backend` "deepseek" is DeepSeek Harness's account in the DeepSeek desktop client; `note` is what the row says while nothing is
 *  under way, `status` whether it is signed in, `elsewhere` that the program's own sign-in works, `end` after the buttons. agentd picks the app's own sign-in once it came through. */
export function KernelLoginRow({ backend, methods = [], note, status, elsewhere, title, info, end }: { backend: string; methods?: Method[]; note?: string; status?: string; elsewhere?: boolean; title?: string; info?: string; end?: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { ro, agentdOff, runtime } = useSettings();
  const login = runtime!.wire.product_login;
  const account = login.accounts[backend];
  const { acting, act } = useSignInAct('runtime');
  const off = ro || agentdOff || acting !== null;
  const deepseek = backend === 'deepseek';
  const start = (method?: Method) =>
    act(`start:${method?.id ?? ''}`, () => loginStart(method?.id), deepseek ? t('kernelLogin.openedDeepseek') : t('kernelLogin.openedBrowser'), (error) => t('shared.loginStartFailed', { error }));
  const errorLabel = login.error ? (runtimeError(login.error)?.label ?? t('kernelLogin.failedUnknown')) : null;
  const failed = errorLabel && login.detail ? t('shared.withDetail', { text: errorLabel, detail: login.detail }) : errorLabel;
  const desc = login.pending
    ? deepseek
      ? t('kernelLogin.pendingDeepseek')
      : t('shared.loginPendingBrowser')
    : (failed ?? note);
  const signedIn = account?.signed_in === true;

  return (
    <SetRow
      id="kernelLogin"
      title={title ?? labelOf('kernelLogin')}
      info={info}
      desc={desc}
      descTone={failed && !login.pending ? 'bad' : undefined}
      control={
        <>
          {login.pending ? (
            <Btn size="sm" loading={acting === 'cancel'} disabled={off} onClick={() => act('cancel', loginCancel, t('shared.loginCanceled'), (error) => t('shared.loginCancelFailed', { error }))}>
              {t('shared.cancelLogin')}
            </Btn>
          ) : (
            <>
              {status && <span className={engine.word}>{status}</span>}
              {methods.length > 1 ? (
                methods.map((m) => (
                  <Btn size="sm" key={m.id} loading={acting === `start:${m.id ?? ''}`} disabled={off} onClick={() => start(m)}>
                    {signedIn ? t('kernelLogin.reloginWith', { method: String(m.name ?? m.id) }) : t('kernelLogin.loginWith', { method: String(m.name ?? m.id) })}
                  </Btn>
                ))
              ) : (
                <Btn size="sm" loading={acting === `start:${methods[0]?.id ?? ''}`} disabled={off} onClick={() => start(methods[0])}>
                  {t(signedIn ? 'kernelLogin.relogin' : elsewhere ? 'kernelLogin.inApp' : 'kernelLogin.login')}
                </Btn>
              )}
              {((signedIn && !deepseek) || backend === 'acp') && (
                <Btn size="sm" loading={acting === 'logout'} disabled={off} onClick={() => act('logout', loginLogout, t('kernelLogin.loggedOut'), (error) => t('shared.logoutFailed', { error }))}>
                  {t('kernelLogin.logout')}
                </Btn>
              )}
            </>
          )}
          {end}
        </>
      }
    />
  );
}
