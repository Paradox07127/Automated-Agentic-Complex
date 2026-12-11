export declare function tsPieces(src: string): Array<[number, string, boolean]>;
export declare function copyHits(file: string, src: string): string[];
export declare function oldWordHits(file: string, src: string): string[];
export declare function cjkHits(file: string, src: string): string[];
export declare function resourceHits(lng: string, table: Record<string, unknown>): string[];
export declare function run(root: string, migrated?: string[]): number;
