import { describe, expect, it } from 'vitest';
import {
  extractQueryTokens,
  scoreSymbolCandidate,
  splitIdentifierParts,
} from '../../src/core/search/symbol-query-ranker.js';

describe('symbol-query-ranker', () => {
  it('strips natural-language stopwords while preserving single camelCase FTS identifiers', () => {
    const nl = extractQueryTokens('year of a date from the family file');
    expect(nl.ftsQuery).toBe('year date family');
    expect(nl.conceptTokens).toEqual(['year', 'date', 'family']);
    expect(nl.mentionsTest).toBe(false);

    const ident = extractQueryTokens('newName');
    expect(ident.ftsQuery).toBe('newName');
    expect(ident.conceptTokens).toEqual(['new', 'name']);

    const withTest = extractQueryTokens('test family year parser');
    expect(withTest.mentionsTest).toBe(true);
  });

  it('splits camelCase and snake_case identifiers', () => {
    expect(splitIdentifierParts('recordYearFromDate')).toEqual(['record', 'year', 'from', 'date']);
    expect(splitIdentifierParts('find_people_by_words')).toEqual(['find', 'people', 'by', 'words']);
  });

  it('ranks Function year extractors above Const tokens, test files, and @line:col closures', () => {
    const tokens = extractQueryTokens('year of a date from the family file');
    const recordYear = scoreSymbolCandidate(
      {
        nodeId: 'Function:af/src/family.ts:recordYear',
        name: 'recordYear',
        type: 'Function',
        filePath: 'af/src/family.ts',
      },
      tokens,
      0.015,
    );
    const yearOf = scoreSymbolCandidate(
      {
        nodeId: 'Function:af/src/dates.ts:yearOf',
        name: 'yearOf',
        type: 'Function',
        filePath: 'af/src/dates.ts',
      },
      tokens,
      0.005,
    );
    const leadBeginConst = scoreSymbolCandidate(
      {
        nodeId: 'Const:af/src/gedcom.ts:LEAD_BEGIN',
        name: 'LEAD_BEGIN',
        type: 'Const',
        filePath: 'af/src/gedcom.ts',
      },
      tokens,
      0.032,
    );
    const testHelper = scoreSymbolCandidate(
      {
        nodeId: 'Function:af/test/dates.test.ts:recordYearHelper',
        name: 'recordYearHelper',
        type: 'Function',
        filePath: 'af/test/dates.test.ts',
      },
      tokens,
      0.02,
    );
    const nestedClosure = scoreSymbolCandidate(
      {
        nodeId: 'Function:af/src/family.ts:outer.recordYear@42:4',
        name: 'recordYear',
        type: 'Function',
        filePath: 'af/src/family.ts',
      },
      tokens,
      0.015,
    );

    expect(recordYear).toBeGreaterThan(leadBeginConst);
    expect(yearOf).toBeGreaterThan(leadBeginConst);
    expect(recordYear).toBeGreaterThan(testHelper);
    expect(recordYear).toBeGreaterThan(nestedClosure);
  });
});
