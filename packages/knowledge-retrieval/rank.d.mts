export function normalize(value: string): string;
export function terms(query: string): string[];
export function bm25Score(length: number, counts: number[], frequencies: number[], count: number, averageLength: number): number;
export function ranks<K>(scores: Map<K, number>): Map<K, number>;
export function hybridScore(lexicalRank: number | undefined, vectorRank: number | undefined): number;
