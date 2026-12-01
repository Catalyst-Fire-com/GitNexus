import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import { describe, expect, it } from 'vitest';
import { tsExportChecker } from '../../src/core/ingestion/export-detection.js';

function findIdentifiers(root: Parser.SyntaxNode, targetName: string): Parser.SyntaxNode[] {
  const matches: Parser.SyntaxNode[] = [];
  const walk = (node: Parser.SyntaxNode): void => {
    if (
      (node.type === 'identifier' ||
        node.type === 'property_identifier' ||
        node.type === 'type_identifier') &&
      node.text === targetName
    ) {
      matches.push(node);
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  return matches;
}

describe('tsExportChecker boundary isolation', () => {
  const parser = new Parser();
  parser.setLanguage(TypeScript.typescript);

  it('marks top-level exports true while stopping nested closures, callbacks, and object-literal members', () => {
    const code = `
      export function top() {
        function inner() {}
        const cb = () => {};
        return cb;
      }
      export const CARD = {
        place: () => {},
        find() {},
      };
      export const run = wrap(() => {});
      export class Foo {
        bar() {
          const local = () => {};
          return local;
        }
      }
    `;
    const root = parser.parse(code).rootNode;
    const isExported = (name: string) => {
      const node = findIdentifiers(root, name)[0];
      expect(node).toBeDefined();
      return tsExportChecker(node, name);
    };

    expect(isExported('top')).toBe(true);
    expect(isExported('inner')).toBe(false);
    expect(isExported('cb')).toBe(false);
    expect(isExported('CARD')).toBe(true);
    expect(isExported('place')).toBe(false);
    expect(isExported('find')).toBe(false);
    expect(isExported('run')).toBe(true);
    expect(isExported('Foo')).toBe(true);
    expect(isExported('bar')).toBe(true);
    expect(isExported('local')).toBe(false);

    const wrapCall = root.descendantsOfType('call_expression')[0];
    const argArrow = wrapCall.descendantsOfType('arrow_function')[0];
    expect(tsExportChecker(argArrow, 'anonymous')).toBe(false);
  });
});
