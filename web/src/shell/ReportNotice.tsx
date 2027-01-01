import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../bridge';
import { writeSettings } from '../data/settings';
import { saveRefused, shellReason } from '../domain/errorText';
import { Btn, Dialog } from '../ui';
import { reportPageException } from './pageException';
import { toast } from './toast';

/** Once, before the first error report is sent: what goes out, and a key that turns it off. Only one of its two keys closes it:
 *  reports go out from then on. */
export function ReportNotice() {
  const { t } = useTranslation(['shell', 'common']);
  const client = useQueryClient();
  const [due, setDue] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    getBridge().app.errorReports().then((r) => setDue(r.due), () => {});
  }, []);
  const fail = (reason: string) => toast(t('reports.notSaved', { reason }), { severity: 'danger' });
  const done = async (on: boolean) => {
    setSaving(true);
    try {
      if (!on) {
        const saved = await writeSettings(client, { errorReports: false });
        if (saved.error) return fail(saveRefused(saved));
      }
      const noted = getBridge().app.errorReportsTold();
      // Off, nothing goes out and the shell asks no more, so the notice goes even when this is not noted.
      if (on) await noted;
      else noted.catch((e) => reportPageException(e, null));
      setDue(false);
    } catch (e) {
      fail(shellReason(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={due}
      title={t('reports.title')}
      footer={
        <>
          <Btn variant="secondary" tail="close" disabled={saving} onClick={() => void done(false)}>{t('reports.off')}</Btn>
          <Btn variant="primary" disabled={saving} onClick={() => void done(true)}>{t('reports.ok')}</Btn>
        </>
      }
    >
      <p>{t('reports.what')}{t('reports.where')}</p>
    </Dialog>
  );
}
