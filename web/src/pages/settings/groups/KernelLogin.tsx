import { useTranslation } from 'react-i18next';
import { codeText } from '../../../domain/errorText';
import { Btn } from '../../../ui';
import { failure, loginCancel, loginLogout, loginStart } from '../api';
import { useSettings } from '../ctx';
import { RUNTIME_ERROR } from '../../../domain/runtimeError';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';

type Method = { id?: string; name?: string };

/** 登录: the saved Codex or Claude Code in the app's own profile, the saved ACP agent's own login with one button per method,
 *  or (backend "deepseek") DeepSeek Harness's account in the DeepSeek desktop client. `before` runs ahead of the sign-in. */
export function KernelLoginRow({ backend, methods = [], before }: { backend: string; methods?: Method[]; before?: (() => Promise<unknown>) | undefined }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, runtime, reload } = useSettings();
  const login = runtime!.wire.product_login;
  const account = login.accounts[backend];
  const off = ro || agentdOff;
  const act = (run: () => Promise<unknown>, done: string, failed: (error: string) => string) =>
    void run().then(
      () => {
        reload('runtime');
        model.notify({ message: done });
      },
      (e: unknown) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
    );
  const deepseek = backend === 'deepseek';
  const start = (method?: Method) =>
    act(async () => (await before?.(), loginStart(method?.id)), deepseek ? t('kernelLogin.openedDeepseek') : t('kernelLogin.openedBrowser'), (error) => t('shared.loginStartFailed', { error }));
  const errorLabel = login.error ? (RUNTIME_ERROR[login.error]?.label ?? codeText(login.error) ?? login.error) : null;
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
          <Btn disabled={off} onClick={() => act(loginCancel, t('shared.loginCanceled'), (error) => t('shared.loginCancelFailed', { error }))}>
            {t('shared.cancelLogin')}
          </Btn>
        ) : (
          <>
            {methods.length > 1 ? (
              methods.map((m) => (
                <Btn key={m.id} disabled={off} onClick={() => start(m)}>
                  {signedIn ? t('kernelLogin.reloginWith', { method: String(m.name ?? m.id) }) : t('kernelLogin.loginWith', { method: String(m.name ?? m.id) })}
                </Btn>
              ))
            ) : (
              <Btn disabled={off} onClick={() => start(methods[0])}>
                {again}
              </Btn>
            )}
            {((account?.signed_in && !deepseek) || backend === 'acp') && (
              <Btn disabled={off} onClick={() => act(loginLogout, t('kernelLogin.loggedOut'), (error) => t('shared.logoutFailed', { error }))}>
                {t('kernelLogin.logout')}
              </Btn>
            )}
          </>
        )
      }
    />
  );
}
