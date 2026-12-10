import { useId, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { Fact, FactKind } from '../../domain';
import { Btn, Field, OverlayPortal, TextArea, useOverlayFocus } from '../../ui';
import { GameSeg } from '../../ui/game';
import { ADD_CATS, catName, factText } from './model';
import { DetailHead } from './parts';
import styles from './Papers.module.css';

/** Blurred scrim with one centred card; Esc, a click outside or 取消 closes it, focus goes back where it was. */
function Overlay({ labelledBy, alert, onClose, children, pop }: { labelledBy: string; alert?: boolean; onClose: () => void; children: ReactNode; pop?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(panel, onClose);
  return (
    <OverlayPortal>
      <div
        className={styles.scrim}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          ref={panel}
          role={alert ? 'alertdialog' : 'dialog'}
          aria-modal="true"
          aria-labelledby={labelledBy}
          tabIndex={-1}
          className={pop ? styles.pop : `${styles.paper} ${styles.warn}`}
          data-theme={pop ? 'dark' : 'light'}
          onKeyDown={trap}
        >
          {children}
        </div>
      </div>
    </OverlayPortal>
  );
}

/** White danger card: red-black hatch along the top, a red triangle, the quoted fact and what deleting it does;
 * `gone`: the other memories that go with it, null for one this view did not read. */
export function DeleteCard({ fact, gone, onCancel, onConfirm }: { fact: Fact; gone: Array<Fact | null>; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const id = useId();
  return (
    <Overlay labelledBy={id} alert onClose={onCancel}>
      <h4 id={id}>
        <span className={styles.wi} aria-hidden="true">
          !
        </span>
        {t('papers.deleteTitle')}
      </h4>
      <q>{factText(fact)}</q>
      <ul>
        <li>{t('papers.deleteNoCite')}</li>
        <li>{t('papers.deleteFinal')}</li>
      </ul>
      {gone.length > 0 && <Gone gone={gone} what="delete" />}
      <div className={styles.btns}>
        <Btn variant="secondary" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="danger" tail="del" onClick={onConfirm}>
          {t('common:actions.delete')}
        </Btn>
      </div>
    </Overlay>
  );
}

/** The other memories a correction or deletion takes with it; null for one this view did not read. */
function Gone({ gone, what }: { gone: Array<Fact | null>; what: 'delete' | 'correct' }) {
  const { t } = useTranslation('memory');
  const shown = gone.filter((f): f is Fact => f != null);
  return (
    <>
      <p>{t(`papers.gone.${what}`)}</p>
      <ul>
        {shown.map((f) => (
          <li key={f.id}>{factText(f)}</li>
        ))}
        {shown.length < gone.length && (
          <li>
            <Trans t={t} i18nKey="papers.goneMore" count={gone.length - shown.length} components={{ num: <span className="num" /> }} />
          </li>
        )}
      </ul>
    </>
  );
}

/** The danger card before a correction that also deletes other memories; `gone` holds null for one this view did not read. */
export function CorrectCard({ fact, gone, onCancel, onConfirm }: { fact: Fact; gone: Array<Fact | null>; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const id = useId();
  return (
    <Overlay labelledBy={id} alert onClose={onCancel}>
      <h4 id={id}>
        <span className={styles.wi} aria-hidden="true">
          !
        </span>
        {t('papers.correctTitle', { count: gone.length })}
      </h4>
      <q>{factText(fact)}</q>
      <Gone gone={gone} what="correct" />
      <div className={styles.btns}>
        <Btn variant="secondary" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="danger" onClick={onConfirm}>
          {t('papers.correctAnyway')}
        </Btn>
      </div>
    </Overlay>
  );
}

/** 清空记忆: the same danger card, armed by typing 删除. `who`: the character whose own facts alone are cleared; null clears every character's. */
export function ClearCard({ who, count, onCancel, onConfirm }: { who: string | null; count: number; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const id = useId();
  const [word, setWord] = useState('');
  const confirmWord = t('papers.clearWord');
  const armed = word.trim() === confirmWord;
  return (
    <Overlay labelledBy={id} alert onClose={onCancel}>
      <h4 id={id}>
        <span className={styles.wi} aria-hidden="true">
          !
        </span>
        {who ? t('papers.clearOneTitle', { who }) : t('papers.clearAllTitle')}
      </h4>
      <p>
        {who ? (
          <Trans t={t} i18nKey="papers.clearOneBody" count={count} values={{ who, word: confirmWord }} components={{ b: <b className="num" /> }} />
        ) : (
          <Trans t={t} i18nKey="papers.clearAllBody" count={count} values={{ word: confirmWord }} components={{ b: <b className="num" /> }} />
        )}
      </p>
      <Field label={t('papers.clearField')} value={word} placeholder={confirmWord} onChange={setWord} />
      <div className={styles.btns}>
        <Btn variant="secondary" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="danger" disabled={!armed} disabledReason={t('papers.clearNeedWord', { word: confirmWord })} onClick={onConfirm}>
          {t('papers.clear')}
        </Btn>
      </div>
    </Overlay>
  );
}

/** 新增一条记忆: the game pop panel; the text and its category; 保存 is the panel's one yellow button. */
export function AddPop({ onCancel, onSave }: { onCancel: () => void; onSave: (text: string, kind: FactKind) => Promise<boolean> }) {
  const { t } = useTranslation(['memory', 'common']);
  const id = useId();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<FactKind>('preference');
  const [busy, setBusy] = useState(false);
  const save = () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    void onSave(text.trim(), kind).then(() => setBusy(false));
  };
  return (
    <Overlay labelledBy={id} pop onClose={onCancel}>
      <DetailHead title={<span id={id}>{t('papers.addTitle')}</span>} micro="New / Memory" />
      <div className={styles.pb}>
        <TextArea label={t('papers.content')} value={text} maxLength={500} rows={3} placeholder={t('papers.addPlaceholder')} onChange={setText} />
        <GameSeg label={t('papers.kind')} caption={t('papers.kind')} micro="Kind" value={kind} options={ADD_CATS.map((c) => ({ value: c.kind, label: catName(c.cat) }))} onChange={(v) => setKind(v as FactKind)} />
        <p>{t('papers.addNote')}</p>
      </div>
      <div className={styles.pf}>
        <Btn variant="secondary" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="primary" icon="check" loading={busy} disabled={!text.trim()} disabledReason={t('contentEmpty')} onClick={save}>
          {t('common:actions.save')}
        </Btn>
      </div>
    </Overlay>
  );
}
