// The shell's own fixes, kept apart from FixCard's agentd ones so ErrorNotice on any surface runs the same op.
import { getBridge } from '../../bridge';
import { tKey } from '../../i18n';
import type { ToastOptions } from '../../shell/toast';

export type Outcome = ToastOptions & { message: string };

export const APP_OPS = {
  'app.action copy_diagnostics': (): Promise<Outcome> =>
    getBridge().app.action('copy_diagnostics').then(
      () => ({ message: tKey('features:fix.copied') }),
      () => ({ message: tKey('features:fix.copyUnsupported'), severity: 'warning' }),
    ),
  'app.action reveal_logs': (): Promise<Outcome> =>
    getBridge().app.action('reveal_logs').then(
      () => ({ message: tKey('features:fix.logsOpened') }),
      () => ({ message: tKey('features:fix.logsUnsupported'), severity: 'warning' }),
    ),
};
