export interface Exception {
  file: string;
  selector: string;
  reason: string;
}
export interface Drawn {
  file: string;
  line: number;
  selector: string;
  kind: string;
  class: 1 | 2 | 3;
  basis: string;
  fix: string;
}
export declare function run(
  srcDir: string,
  exceptions?: Exception[],
): { files: number; drawn: Drawn[]; excepted: Drawn[]; summary: { byClass: Record<1 | 2 | 3, number> } };
