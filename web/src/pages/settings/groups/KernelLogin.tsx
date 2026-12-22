import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { codeText } from '../../../domain/errorText';
import { Btn } from '../../../ui';
import { failure, loginCancel, loginLogout, loginStart } from '../api';
import { useSettings, type Reloadable } from '../ctx';
import { RUNTIME_ERROR } from '../../../domain/runtimeError';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';

type Method = { id?: string; name?: string };

/** A sign-in button's run: `acting` is its key until it settles; then `reloadKey` reads again and a notice says how it went. */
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
        (e: unknown) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
      )
      .finally(() => setActing((cur) => (cur === key ? null : cur)));
  };
  return { acting, act };
}

/** 登录: the saved Codex or Claude Code in the app's own profile, the saved ACP agent's own login with one button per method,
 *  or (backend "deepseek") DeepSeek Harness's account in the DeepSeek desktop client. `before` runs ahead of the sign-in. */
export function KernelLoginRow({ backend, methods = [], before }: { backend: string; methods?: Method[]; before?: (() => Promise<unknown>) | undefined }) {
  const { t } = useTranslation('settingsGroups');
  const { ro, agentdOff, runtime } = useSettings();
  const login = runtime!.wire.product_login;
  const account = login.accounts[backend];
  const { acting, act } = useSignInAct('runtime');
  const off = ro || agentdOff || acting !== null;
  const deepseek = backend === 'deepseek';
  const start = (method?: Method) =>
    act(`start:${method?.id ?? ''}`, async () => (await before?.(), loginStart(method?.id)), deepseek ? t('kernelLogin.openedDeepseek') : t('kernelLogin.openedBrowser'), (error) => t('shared.loginStartFailed', { error }));
  const known = login.error ? (RUNTIME_ERROR[login.error]?.label ?? codeText(login.error)) : null;
  const unknown = login.error != null && known == null;
  const errorLabel = unknown ? t('kernelLogin.failedUnknown') : known;
  const failed = errorLabel && login.detail ? t('shared.withDetail', { text: errorLabel, detail: login.detail }) : errorLabel;
  const desc = login.pending
    ? deepseek
      ? t('kernelLogin.pendingDeepseek')
      : t('shared.loginPendingBrowser')
    : (failed ?? (account?.signed_in ? [account.email, account.plan].filter(Boolean).join(' │ ') || t('shared.signedIn') : account ? t('kernelLogin.notYet') : undefined));
  const signedIn = account?.signed_in === true;
  const again = signedIn ? t('kernelLogin.relogin') : t('kernelLogin.login');

  return (
    <SetRow
      id="kernelLogin"
      title={labelOf('kernelLogin')}
      desc={desc}
      descTone={failed && !login.pending ? 'bad' : undefined}
      control={
        login.pending ? (
          <Btn loading={acting === 'cancel'} disabled={off} onClick={() => act('cancel', loginCancel, t('shared.loginCanceled'), (error) => t('shared.loginCancelFailed', { error }))}>
            {t('shared.cancelLogin')}
          </Btn>
        ) : (
          <>
            {methods.length > 1 ? (
              methods.map((m) => (
                <Btn key={m.id} loading={acting === `start:${m.id ?? ''}`} disabled={off} onClick={() => start(m)}>
                  {signedIn ? t('kernelLogin.reloginWith', { method: String(m.name ?? m.id) }) : t('kernelLogin.loginWith', { method: String(m.name ?? m.id) })}
                </Btn>
              ))
            ) : (
              <Btn loading={acting === `start:${methods[0]?.id ?? ''}`} disabled={off} onClick={() => start(methods[0])}>
                {again}
              </Btn>
            )}
            {((account?.signed_in && !deepseek) || backend === 'acp') && (
              <Btn loading={acting === 'logout'} disabled={off} onClick={() => act('logout', loginLogout, t('kernelLogin.loggedOut'), (error) => t('shared.logoutFailed', { error }))}>
                {t('kernelLogin.logout')}
              </Btn>
            )}
          </>
        )
      }
    />
  );
}
