import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** Mounts `children` anew in each display language, so text read outside a hook (module tables, `i18next.t`) is read again. */
export function LanguageRoot({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation();
  return <Fragment key={i18n.language}>{children}</Fragment>;
}
