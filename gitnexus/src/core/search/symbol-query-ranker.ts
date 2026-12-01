/**
 * Lexical symbol-first ranking helpers for LocalBackend `_queryImpl`.
 *
 * Keeps raw FTS/semantic recall intact for exact identifiers while stripping
 * English/code stopwords for natural-language queries and rescoring merged
 * candidates so matching functions/methods/classes rank above noisy constants,
 * test files, and nested closures.
 */

const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'from',
  'by',
  'with',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'how',
  'what',
  'where',
  'when',
  'which',
  'who',
  'whom',
  'why',
  'does',
  'do',
  'did',
  'can',
  'could',
  'should',
  'would',
  'will',
  'into',
  'onto',
  'out',
  'about',
  'as',
  'all',
  'any',
  'some',
  'code',
  'file',
  'files',
  'function',
  'functions',
  'method',
  'methods',
  'class',
  'classes',
  'symbol',
  'symbols',
]);

const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i;

const KIND_MULTIPLIER: Record<string, number> = {
  Function: 1.15,
  Method: 1.15,
  Class: 1.15,
  Route: 1.15,
  Tool: 1.15,
  Interface: 1.0,
  TypeAlias: 1.0,
  Const: 0.75,
  Variable: 0.75,
  Property: 0.75,
  File: 0.6,
};

export interface QueryTokenPlan {
  rawQuery: string;
  ftsQuery: string;
  conceptTokens: string[];
  rawTokens: string[];
  mentionsTest: boolean;
}

export interface RankableSymbolCandidate {
  nodeId?: string;
  name?: string;
  type?: string;
  filePath?: string;
}

/** Split an identifier or path into lowercase camelCase/snake_case/kebab-case parts. */
export function splitIdentifierParts(text: string): string[] {
  if (!text) return [];
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Tokenize a query into FTS text and stopword-filtered concept tokens. */
export function extractQueryTokens(rawQuery: string): QueryTokenPlan {
  const trimmed = rawQuery.trim();
  const rawWords = trimmed.split(/\s+/).filter(Boolean);
  const rawTokens = [
    ...new Set(
      trimmed
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean),
    ),
  ];
  const mentionsTest = rawTokens.some((t) => t === 'test' || t === 'tests' || t === 'spec');

  const splitConcepts = rawWords.flatMap((w) => splitIdentifierParts(w));
  const filtered = [...new Set(splitConcepts.filter((t) => !QUERY_STOPWORDS.has(t)))];
  const conceptTokens = filtered.length > 0 ? filtered : [...new Set(splitConcepts)];

  // Preserve single-token queries verbatim (e.g. camelCase identifiers for FTS).
  let ftsQuery = trimmed;
  if (rawWords.length > 1) {
    const ftsWords = rawWords.filter((w) => !QUERY_STOPWORDS.has(w.toLowerCase()));
    ftsQuery = (ftsWords.length > 0 ? ftsWords : rawWords).join(' ');
  }

  return { rawQuery: trimmed, ftsQuery, conceptTokens, rawTokens, mentionsTest };
}

/**
 * Compute a symbol-first score combining RRF baseline, lexical identifier/path
 * matches, symbol kind priority, and test/closure penalties.
 */
export function scoreSymbolCandidate(
  candidate: RankableSymbolCandidate,
  tokens: QueryTokenPlan,
  baseScore: number,
): number {
  const name = (candidate.name ?? '').toLowerCase();
  const filePath = (candidate.filePath ?? '').toLowerCase();
  const nameParts = new Set(splitIdentifierParts(candidate.name ?? ''));
  const pathParts = new Set(splitIdentifierParts(filePath));
  const normalizedQuery = tokens.rawQuery.toLowerCase();

  let lexicalBoost = 0;
  if (name && name === normalizedQuery) {
    lexicalBoost += 2.0;
  }

  let matchedConcepts = 0;
  for (const token of tokens.conceptTokens) {
    let matched = false;
    if (nameParts.has(token)) {
      lexicalBoost += 0.8;
      matched = true;
    } else if (token.length >= 3 && name.includes(token)) {
      lexicalBoost += 0.35;
      matched = true;
    }
    if (pathParts.has(token) || (token.length >= 3 && filePath.includes(token))) {
      lexicalBoost += 0.2;
      matched = true;
    }
    if (matched) matchedConcepts += 1;
  }

  if (matchedConcepts >= 2) {
    lexicalBoost += 0.6 * matchedConcepts;
  }

  const kindMult = KIND_MULTIPLIER[candidate.type ?? ''] ?? 0.9;
  const isTest = !tokens.mentionsTest && Boolean(filePath) && TEST_FILE_RE.test(filePath);
  const testMult = isTest ? 0.35 : 1.0;
  const closureMult = candidate.nodeId?.includes('@') ? 0.4 : 1.0;

  return (baseScore + lexicalBoost) * kindMult * testMult * closureMult;
}
