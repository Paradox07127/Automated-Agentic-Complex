export interface Fragment {
  file: string;
  start: number;
  end: number;
  text: string;
}
export declare function normalize(text: string): string;
export declare function cloneKey(a: { file: string; text: string }, b: { file: string; text: string }): string;
export declare function diff(
  found: string[],
  baseline: string[],
): { fresh: string[]; moved: { from: string; to: string }[]; gone: string[] };
export declare function scan(web: string): { a: Fragment; b: Fragment; lines: number; key: string }[] | null;
