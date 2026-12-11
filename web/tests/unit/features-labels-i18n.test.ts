// Label tables of the `features` namespace keyed by ids from data: every id the code knows reads as words in each display language.
import { afterAll, describe, expect, it } from 'vitest';
import zh from '../../../protocol/i18n/zh-Hans/features.json';
import { dangerRuleText } from '../../src/features/approval';
import { BEHAVIOR, doing, PLAY_REFUSED, stateWord } from '../../src/features/character/labels';
import { CAUSE_LABELS } from '../../src/features/character/tables';
import { ADJUSTED, outfitImportReason, outfitImportWarning, SECTIONS } from '../../src/pages/character/labels';
import { SWITCH_STAGE_LABELS } from '../../src/pages/character/switchStages';
import { BEAT_SOURCE, CAUSE_SHORT, CAUSES } from '../../src/pages/diag/stateLabels';
import { MMD_IGNORED_REASON } from '../../src/pages/mmd/labels';
import { importStageLabel } from '../../src/features/character/useImportState';
import { DECIDE_FAIL } from '../../src/features/task';
import i18n, { UI_LANGUAGES } from '../../src/i18n';

const CJK = /[぀-ヿ㐀-鿿]/;

/** Every label the tables and the id-taking functions give for the ids they know. */
function labels(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const table = (name: string, t: Record<string, string>) => Object.entries(t).forEach(([id, v]) => out.push([`${name}.${id}`, v]));
  table('CAUSES', CAUSES);
  table('CAUSE_SHORT', CAUSE_SHORT);
  table('CAUSE_LABELS', CAUSE_LABELS);
  table('BEHAVIOR', BEHAVIOR);
  table('BEAT_SOURCE', BEAT_SOURCE);
  table('MMD_IGNORED_REASON', MMD_IGNORED_REASON);
  table('PLAY_REFUSED', PLAY_REFUSED);
  table('ADJUSTED', ADJUSTED);
  table('SWITCH_STAGE_LABELS', SWITCH_STAGE_LABELS);
  Object.entries(SECTIONS).forEach(([id, s]) => out.push([`SECTIONS.${id}.name`, s.name], [`SECTIONS.${id}.note`, s.note]));
  Object.entries(DECIDE_FAIL).forEach(([id, f]) => out.push([`DECIDE_FAIL.${id}`, f.text], ...(f.next ? [[`DECIDE_FAIL.${id}.next`, f.next] as [string, string]] : [])));
  Object.keys(zh.character.doing).forEach((id) => out.push([`doing.${id}`, doing(id)!]));
  for (const [attr, codes] of Object.entries(zh.character.state)) {
    Object.keys(codes).forEach((code) => out.push([`stateWord.${attr}.${code}`, stateWord(attr as keyof typeof zh.character.state, code)]));
  }
  Object.keys(zh.approval.dangerRule).forEach((id) => out.push([`dangerRuleText.${id}`, dangerRuleText(id)]));
  Object.keys(zh.character.outfitImport).forEach((id) => out.push([`outfitImportReason.${id}`, outfitImportReason(id, undefined)]));
  Object.keys(zh.character.importStage).forEach((id) => out.push([`importStageLabel.${id}`, importStageLabel(id)]));
  Object.keys(zh.character.outfitWarning).filter((id) => id !== 'shader_patch_ignored_files').forEach((id) => out.push([`outfitImportWarning.${id}`, outfitImportWarning(`${id}:a.ini:b.dds`)]));
  return out;
}

describe('features label tables', () => {
  afterAll(() => i18n.changeLanguage('zh-Hans'));

  it.each(UI_LANGUAGES)('reads every known id in %s', async (lng) => {
    await i18n.changeLanguage(lng);
    for (const [id, text] of labels()) {
      expect(text, id).toBeTruthy();
      expect(text, id).not.toMatch(/^(features:)?(character|approval|task)\./);
      if (lng === 'en') expect(text, id).not.toMatch(CJK);
      if (lng === 'zh-Hans') expect(text, id).toMatch(CJK);
    }
  });
});
