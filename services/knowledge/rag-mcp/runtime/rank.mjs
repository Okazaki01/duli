// Shared, side-effect-free ranking primitives used by both local and internal RAG.
export const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');

export function terms(query) {
  const output = [];
  for (const piece of query.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (/^\p{Script=Han}+$/u.test(piece)) {
      const characters = Array.from(piece);
      if (characters.length === 1) output.push(piece);
      else for (let index = 0; index < characters.length - 1; index++) output.push(characters[index] + characters[index + 1]);
    } else output.push(piece);
  }
  return [...new Set(output)].slice(0, 48);
}

export function bm25Score(length, counts, frequencies, count, averageLength) {
  let score = 0;
  for (let index = 0; index < counts.length; index++) if (counts[index]) {
    const idf = Math.log(1 + (count - frequencies[index] + .5) / (frequencies[index] + .5));
    score += idf * (counts[index] * 2.2) / (counts[index] + 1.2 * (.25 + .75 * length / averageLength));
  }
  return score;
}

export function ranks(scores) {
  return new Map([...scores].sort((a, b) => b[1] - a[1]).map(([id], index) => [id, index + 1]));
}

export const hybridScore = (lexicalRank, vectorRank) =>
  (lexicalRank === undefined ? 0 : 2 / (60 + lexicalRank)) + (vectorRank === undefined ? 0 : 1 / (60 + vectorRank));
