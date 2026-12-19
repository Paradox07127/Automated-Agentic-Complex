// The failure table's words (protocol/i18n errors) and the domain text built from wire codes, in each display language.
import { afterEach, describe, expect, it } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { activityLabel, stateVisual } from '../../src/domain';
import { codeText, failureLine, failureWords } from '../../src/domain/errorText';
import { formatAgo } from '../../src/domain/time';
import i18n, { UI_LANGUAGES, tKey } from '../../src/i18n';

const TABLE = (errors as FailureTable).errors;

afterEach(async () => {
  await i18n.changeLanguage('zh-Hans');
});

describe('failure words', () => {
  it('has every code of protocol/errors/errors.json in all three languages, zh-Hans as the table writes it', async () => {
    await i18n.loadLanguages([...UI_LANGUAGES]);
    for (const lng of UI_LANGUAGES) {
      for (const e of TABLE) {
        for (const part of ['reason', 'next'] as const) {
          const text = tKey(`errors:${e.code}.${part}`, { lng });
          expect(text, `${lng} ${e.code}.${part}`).not.toBe(`${e.code}.${part}`);
          expect(text.trim(), `${lng} ${e.code}.${part}`).not.toBe('');
        }
      }
    }
    for (const e of TABLE) expect([tKey(`errors:${e.code}.reason`), tKey(`errors:${e.code}.next`)]).toEqual([e.user_reason, e.user_next]);
  });

  it('reads a table code, an unknown code and a page code in the display language', async () => {
    await i18n.changeLanguage('en');
    expect(failureWords({ code: 'host_exit' })).toMatchObject({ reason: 'The Operator renderer quit unexpectedly', logs: true });
    expect(failureLine({ code: 'bundle_mismatch' }, 'renderer')).toBe("The Operator renderer didn’t finish this action (code bundle_mismatch). Check the details in the log");
    expect(codeText('switching')).toBe('Another Operator switch hasn’t finished yet. Try again after the current switch finishes');
    expect(codeText('timeout')).toBe('The request timed out; try again later, or test the model connection in Settings › AI Engine');
    await i18n.changeLanguage('ja');
    expect(failureWords({ code: 'superseded' })).toMatchObject({ reason: 'このリクエストは後のリクエストに置き換えられました', logs: false });
  });

  it('puts a step to the log only where the zh-Hans next step names the log', () => {
    expect(failureWords({ code: 'host_exit' }).logs).toBe(true);
    expect(failureWords({ code: 'pack_rejected' }).logs).toBe(false);
  });
});

describe('domain words', () => {
  it('reads states, counts and activity ids in the display language', async () => {
    await i18n.changeLanguage('en');
    expect(stateVisual('running_tool').label).toBe('Running Tool');
    expect(stateVisual('done').label).toBe('Completed');
    expect([formatAgo(60 * 60_000), formatAgo(3 * 60 * 60_000)]).toEqual(['1 hour ago', '3 hours ago']);
    expect([activityLabel('gaming'), activityLabel('sleeping')]).toEqual(['Gaming', 'Other Activity']);
  });
});
