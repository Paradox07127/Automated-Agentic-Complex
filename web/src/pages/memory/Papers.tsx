import { useId, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import type { Fact, FactKind } from '../../domain';
import { Btn, Dialog, Field, OverlayPortal, pickTracks, TextArea, useGameClip, useOverlayFocus } from '../../ui';
import { GameSeg } from '../../ui/game';
import { ADD_CATS, catName, catOf, CATS, factText } from './model';
import { DetailHead } from './parts';
import styles from './Papers.module.css';

/** popupIn: the scrim fades in, then the card comes up. */
const POPUP_IN = pickTracks(gameClips.popupIn, ['blur', 'band']);

/** Blurred scrim with one centred dark card; Esc, a click outside or 取消 closes it, focus goes back where it was. */
function Overlay({ labelledBy, onClose, children }: { labelledBy: string; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(panel, onClose);
  useGameClip(POPUP_IN, scrim, { autoplay: true });
  return (
    <OverlayPortal>
      <div
        ref={scrim}
        className={styles.scrim}
        data-g="blur"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1} className={styles.pop} data-g="band" data-theme="dark" onKeyDown={trap}>
          {children}
        </div>
      </div>
    </OverlayPortal>
  );
}

/** 删除: the alarm strip says it can't be undone, then the fact itself and what deleting it does;
 * `gone`: the other memories that go with it, null for one this view did not read. */
export function DeleteCard({ fact, gone, onCancel, onConfirm }: { fact: Fact; gone: Array<Fact | null>; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  return (
    <Dialog
      open
      danger
      title={t('papers.deleteTitle')}
      alarm={t('papers.deleteFinal')}
      onClose={onCancel}
      footer={
        <>
          <Btn variant="secondary" onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="danger" tail="del" onClick={onConfirm}>
            {t('common:actions.delete')}
          </Btn>
        </>
      }
    >
      <div className={styles.paper}>
        <q>{factText(fact)}</q>
        <p>{t('papers.deleteNoCite')}</p>
        {gone.length > 0 && <Gone gone={gone} />}
      </div>
    </Dialog>
  );
}

/** The other memories a deletion takes with it; null for one this view did not read. */
function Gone({ gone }: { gone: Array<Fact | null> }) {
  const { t } = useTranslation('memory');
  const shown = gone.filter((f): f is Fact => f != null);
  return (
    <>
      <p>{t('papers.gone.delete')}</p>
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

/** 清空记忆: the same alarm, how many go and from which categories, armed by typing 删除.
 * `who`: the character whose own facts alone are cleared, null clears every character's; `facts`: the ones it deletes. */
export function ClearCard({ who, facts, onCancel, onConfirm }: { who: string | null; facts: Fact[]; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const [word, setWord] = useState('');
  const confirmWord = t('papers.clearWord');
  const armed = word.trim() === confirmWord;
  const count = facts.length;
  const cats = CATS.map((c) => ({ id: c.id, n: facts.filter((f) => catOf(f) === c.id).length })).filter((c) => c.n > 0);
  return (
    <Dialog
      open
      danger
      title={who ? t('papers.clearOneTitle', { who }) : t('papers.clearAllTitle')}
      alarm={t('papers.deleteFinal')}
      onClose={onCancel}
      footer={
        <>
          <Btn variant="secondary" onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="danger" disabled={!armed} disabledReason={t('papers.clearNeedWord', { word: confirmWord })} onClick={onConfirm}>
            {t('papers.clear')}
          </Btn>
        </>
      }
    >
      <div className={styles.paper}>
        <p>
          {who ? (
            <Trans t={t} i18nKey="papers.clearOneBody" count={count} values={{ who, word: confirmWord }} components={{ b: <b className="num" /> }} />
          ) : (
            <Trans t={t} i18nKey="papers.clearAllBody" count={count} values={{ word: confirmWord }} components={{ b: <b className="num" /> }} />
          )}
        </p>
        {cats.length > 0 && (
          <ul>
            {cats.map((c) => (
              <li key={c.id}>
                <Trans t={t} i18nKey="papers.clearItem" count={c.n} values={{ cat: catName(c.id) }} components={{ num: <span className="num" /> }} />
              </li>
            ))}
          </ul>
        )}
        <Field label={t('papers.clearField')} value={word} placeholder={confirmWord} onChange={setWord} />
      </div>
    </Dialog>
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
    <Overlay labelledBy={id} onClose={onCancel}>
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
        <Btn variant="primary" loading={busy} disabled={!text.trim()} disabledReason={t('contentEmpty')} onClick={save}>
          {t('common:actions.save')}
        </Btn>
      </div>
    </Overlay>
  );
}
