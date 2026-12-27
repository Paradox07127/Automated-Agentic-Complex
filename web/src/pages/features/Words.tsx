import { Fragment, useMemo } from 'react';
import i18next from '../../i18n';

/** Text whose lines break between words alone, in Chinese and Japanese too: with `word-break: keep-all` a line can end only at a <wbr>. */
export function Words({ text }: { text: string }) {
  const lang = i18next.language;
  const parts = useMemo(() => {
    const out: string[] = [];
    for (const { segment } of new Intl.Segmenter(lang, { granularity: 'word' }).segment(text)) {
      const last = out.at(-1);
      // Punctuation stays with the word before it, an opening bracket with the one after. A single character goes with a word of
      // two: the segmenter cuts some words of three there.
      const joins = last !== undefined && (/^[，。、；：！？）」》›\s,.;:!?)\]]/.test(segment) || /[「（《›\s([]$/.test(last) || (segment.length === 1 && last.length === 2 && !/[ -~]/.test(segment + last)));
      if (joins) out[out.length - 1] = last + segment;
      else out.push(segment);
    }
    return out;
  }, [text, lang]);
  return parts.map((p, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {p}
    </Fragment>
  ));
}
