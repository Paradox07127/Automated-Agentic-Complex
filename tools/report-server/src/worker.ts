// The receiver of the app's error reports, a Cloudflare Worker over D1. It keeps a report's own fields and the day it came, and
// nothing of the request: no address, no header, no log line (wrangler.jsonc turns the platform's logs off).
import { isReport, REPORT_BYTES, signatureOf } from '../../../app/electron/src/common/report.ts';

interface Statement { bind(...values: unknown[]): Statement }
export interface Env {
  DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown> };
  LIMIT: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

/** `samples`: of one failure a day. `kept`: whole days after the one a report came; with that day, the wait for the next cleanup
 *  and the 7 days D1's own history holds a deleted row, no report is there for more than 90. */
export const LIMITS = { samples: 5, signaturesADay: 2000, kept: 81 } as const;

const answer = (status: number) => new Response(null, { status });
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The body as text, null for one that is longer than a report can be. */
async function bodyOf(request: Request): Promise<string | null> {
  if (Number(request.headers.get('Content-Length') ?? 0) > REPORT_BYTES || request.body === null) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > REPORT_BYTES) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(await new Blob(chunks as BlobPart[]).arrayBuffer());
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== '/v1/report') return answer(404);
    if (request.method !== 'POST') return answer(405);
    if (!(await env.LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? '' })).success) return answer(429);
    const text = await bodyOf(request);
    if (text === null) return answer(413);
    let report: unknown;
    try {
      report = JSON.parse(text);
    } catch {
      return answer(400);
    }
    if (!isReport(report)) return answer(400);
    const signature = signatureOf(report), today = day(Date.now());
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO daily (day, signature, n) SELECT ?1, ?2, 1
        WHERE EXISTS (SELECT 1 FROM daily WHERE day = ?1 AND signature = ?2) OR (SELECT count(*) FROM daily WHERE day = ?1) < ?3
        ON CONFLICT (day, signature) DO UPDATE SET n = n + 1`).bind(today, signature, LIMITS.signaturesADay),
      env.DB.prepare(`INSERT INTO samples (day, signature, body) SELECT ?1, ?2, ?3
        WHERE EXISTS (SELECT 1 FROM daily WHERE day = ?1 AND signature = ?2) AND (SELECT count(*) FROM samples WHERE day = ?1 AND signature = ?2) < ?4`)
        .bind(today, signature, JSON.stringify(report), LIMITS.samples),
    ]);
    return answer(204);
  },

  /** Daily (wrangler.jsonc triggers). */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    const oldest = day(Date.now() - LIMITS.kept * 86_400_000);
    await env.DB.batch(['daily', 'samples'].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE day < ?1`).bind(oldest)));
  },
};
