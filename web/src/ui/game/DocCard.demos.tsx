import { DocRow } from './DocRow';
import { PhraseRow } from './PhraseRow';
import type { DocCardProps, DocListProps } from './DocCard';

// The persona mock's card: two dossier rows, then the catchphrase list.
export const DocCardDemos: Array<{ name: string; props: DocCardProps }> = [
  {
    name: 'persona',
    props: {
      title: '设定',
      children: (
        <>
          <DocRow label="称呼你" value="管理员" changed onMore={() => undefined} />
          <DocRow label="身份" value="宏山科学院的研究员，现在借调来做你的助手。" onMore={() => undefined} />
        </>
      ),
    },
  },
];

export const DocListDemos: Array<{ name: string; props: DocListProps }> = [
  {
    name: 'phrases',
    props: {
      label: '口头禅',
      children: (
        <>
          <PhraseRow text="……嗯，我在。" when="被点击时" onMore={() => undefined} />
          <PhraseRow text="添加口头禅" add onAdd={() => undefined} />
        </>
      ),
    },
  },
];
