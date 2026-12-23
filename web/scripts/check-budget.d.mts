export interface Judged {
  area: string;
  count: number;
  budget: number;
}
export declare function budgetFor(count: number): number;
export declare function kindOf(path: string): string | null;
export declare function areaOf(path: string): string | null;
export declare function judge(counts: Record<string, number>, budgets: Record<string, number>): { over: Judged[]; low: Judged[] };
export declare function count(root: string): Record<string, number>;
