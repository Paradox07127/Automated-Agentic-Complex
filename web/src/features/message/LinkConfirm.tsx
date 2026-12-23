import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { toast } from '../../shell/toast';
import { Btn, Dialog, Icon, OverlayPortal, reasonOf, useOverlayFocus } from '../../ui';
import styles from './Message.module.css';

/** The address when it is http or https; null for anything else (javascript:, file:, relative paths). */
export function webUrl(href: string): URL | null {
  if (!/^https?:\/\//i.test(href)) return null;
  return URL.parse(href);
}

export function LinkConfirm({ url, onClose }: { url: URL; onClose: () => void }) {
  const { t } = useTranslation(['chat', 'common']);
  const [why, setWhy] = useState<string | null>(null);
  const href = url.href;
  // The host follows the last `@` of the authority; a user name can contain the host's own text.
  const start = href.indexOf('://') + 3;
  const at = start + (href.slice(start).split(/[/?#]/, 1)[0] ?? '').lastIndexOf('@') + 1;
  const failed = (e: unknown) => setWhy(reasonOf(e));
  return (
    <Dialog
      open
      title={t('link.title')}
      onClose={onClose}
      footer={
        <>
          <Btn variant="secondary" tail="close" onClick={onClose}>{t('common:actions.cancel')}</Btn>
          <Btn onClick={() => void getBridge().clipboard.writeText(href).then(() => { toast(t('link.copied')); onClose(); }, failed)}>{t('link.copy')}</Btn>
          <Btn variant="primary" onClick={() => void getBridge().open.url(href).then(onClose, failed)}>{t('common:actions.open')}</Btn>
        </>
      }
    >
      <p className={styles.url} data-selectable="">
        {href.slice(0, at)}
        <b>{url.host}</b>
        {href.slice(at + url.host.length)}
      </p>
      {why && <p role="alert" className={styles.swapWhy}>{why}</p>}
    </Dialog>
  );
}

/** Opens the confirm card of the message around a link; the message holds the card, so a link redrawn while a reply streams keeps it open. */
export const ConfirmCtx = createContext<(url: URL) => void>(() => undefined);

/** An address that opens only through the confirm card. */
function useConfirm(url: URL) {
  const confirm = useContext(ConfirmCtx);
  const onClick = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    confirm(url);
  };
  const onAuxClick = (e: { button: number; preventDefault: () => void }) => {
    if (e.button === 1) onClick(e);
  };
  return { href: url.href, onClick, onAuxClick };
}

export function MessageLink({ url, children }: { url: URL; children: ReactNode }) {
  return <a {...useConfirm(url)} className={styles.link}>{children}</a>;
}

/** A bare address on its own line. */
export function LinkCard({ url }: { url: URL }) {
  return (
    <a {...useConfirm(url)} className={styles.lnk}>
      <span className={styles.fav} aria-hidden="true">{url.hostname.charAt(0).toUpperCase()}</span>
      <span className={styles.lnkText}>
        <b>{url.host}</b>
        <small>{`${url.pathname}${url.search}`}</small>
      </span>
      <Icon name="g-link" size={20} />
    </a>
  );
}

export function MessageImage({ src, alt }: { src: string; alt: string }) {
  const { t } = useTranslation('chat');
  // The address that failed or is open large: another picture in the same place starts fresh.
  const [failed, setFailed] = useState<string | null>(null);
  const [big, setBig] = useState<string | null>(null);
  if (failed === src) return <span className={styles.picFail}>{t('image.failed')}</span>;
  return (
    <>
      <button type="button" className={styles.pic} aria-label={t('image.enlarge', { name: alt || t('image.name') })} onClick={() => setBig(src)}>
        <img src={src} alt={alt} onError={() => setFailed(src)} />
      </button>
      {big === src && (
        <OverlayPortal>
          <LightboxBody src={src} alt={alt} onClose={() => setBig(null)} />
        </OverlayPortal>
      )}
    </>
  );
}

function LightboxBody({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const { t } = useTranslation('chat');
  const panel = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(panel, onClose);
  return (
    <div ref={panel} role="dialog" aria-modal="true" aria-label={alt || t('image.name')} tabIndex={-1} className={styles.lightbox} onClick={onClose} onKeyDown={trap}>
      <img src={src} alt={alt} />
    </div>
  );
}
