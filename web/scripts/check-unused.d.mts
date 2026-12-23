export interface KnipIssue {
  file: string;
  [kind: string]: unknown;
}
export declare function entries(report: { issues: KnipIssue[] }): string[];
export declare function diff(found: string[], baseline: string[]): { fresh: string[]; gone: string[] };
