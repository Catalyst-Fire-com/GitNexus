/**
 * Resolves a TypeScript type-expression AST node to the underlying named type
 * (or call target path for `ReturnType<...>`) when it unambiguously identifies
 * a single member-bearing type.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Utility types that keep the members of their FIRST type argument (a subset
 *  or a modifier of them), so a call through the alias is a call on that type. */
export const MEMBER_PRESERVING_UTILITIES = new Set([
  'Pick',
  'Omit',
  'Partial',
  'Readonly',
  'Required',
  'DurableObjectStub',
]);

/** Convert `Base["prop"]["method"]` to `"Base.prop.method"`, or null. */
function lookupTypeToPath(node: SyntaxNode): string | null {
  const parts: string[] = [];
  let cur: SyntaxNode | null = node;
  while (cur !== null && cur.type === 'lookup_type') {
    const idxNode = cur.namedChild(1);
    const baseNode = cur.namedChild(0);
    if (idxNode === null || baseNode === null) return null;
    const rawProp = idxNode.text.trim();
    const unquoted =
      (rawProp.startsWith('"') && rawProp.endsWith('"')) ||
      (rawProp.startsWith("'") && rawProp.endsWith("'"))
        ? rawProp.slice(1, -1)
        : null;
    if (unquoted === null || !/^[A-Za-z_$][\w$]*$/.test(unquoted)) return null;
    parts.unshift(unquoted);
    cur = baseNode;
  }
  if (cur === null) return null;
  if (cur.type === 'type_identifier' || cur.type === 'identifier') {
    parts.unshift(cur.text);
    return parts.join('.');
  }
  return null;
}

/** Resolve `ReturnType<typeof expr>` or `ReturnType<Base["prop"]["get"]>` to `"expr()"` / `"Base.prop.get()"`. */
function tsReturnTypeAliasTarget(value: SyntaxNode): string | null {
  const args =
    value.childForFieldName('type_arguments') ??
    value.namedChildren.find((c) => c.type === 'type_arguments') ??
    null;
  const first = args?.namedChildren[0];
  if (first === undefined) return null;
  if (first.type === 'type_query') {
    const expr = first.firstNamedChild;
    if (expr !== null && /^[A-Za-z_$][\w$.]*$/.test(expr.text)) return `${expr.text}()`;
    return null;
  }
  if (first.type === 'lookup_type') {
    const path = lookupTypeToPath(first);
    return path !== null ? `${path}()` : null;
  }
  return null;
}

/** Flatten nested `intersection_type` / `parenthesized_type` arms. */
function collectIntersectionArms(node: SyntaxNode, out: SyntaxNode[]): void {
  if (node.type === 'parenthesized_type') {
    if (node.firstNamedChild !== null) collectIntersectionArms(node.firstNamedChild, out);
    return;
  }
  if (node.type === 'intersection_type') {
    for (const child of node.namedChildren) {
      collectIntersectionArms(child, out);
    }
    return;
  }
  out.push(node);
}

/** The type an alias's or annotation's value names, when it names one underlying type:
 *  a bare `type_identifier`, the first argument of a member-preserving utility
 *  (including `DurableObjectStub<T>`), a `lookup_type`, `ReturnType<...>`, or an
 *  `intersection_type` whose non-object-literal constituents all agree on one type. */
export function tsAliasTarget(
  value: SyntaxNode | null,
): { node: SyntaxNode; text: string } | undefined {
  if (value === null) return undefined;
  if (value.type === 'parenthesized_type') {
    return tsAliasTarget(value.firstNamedChild);
  }
  if (value.type === 'intersection_type') {
    const arms: SyntaxNode[] = [];
    collectIntersectionArms(value, arms);
    let resolvedText: string | undefined;
    for (const arm of arms) {
      if (arm.type === 'object_type') continue;
      const target = tsAliasTarget(arm);
      if (target === undefined) return undefined;
      if (resolvedText === undefined) {
        resolvedText = target.text;
      } else if (resolvedText !== target.text) {
        return undefined;
      }
    }
    return resolvedText !== undefined ? { node: value, text: resolvedText } : undefined;
  }
  if (value.type === 'type_identifier') return { node: value, text: value.text };
  if (value.type === 'lookup_type') {
    const path = lookupTypeToPath(value);
    return path !== null ? { node: value, text: path } : undefined;
  }
  if (value.type !== 'generic_type') return undefined;
  const name = value.childForFieldName('name');
  if (name === null) return undefined;
  if (name.text === 'ReturnType') {
    const ret = tsReturnTypeAliasTarget(value);
    return ret !== null ? { node: value, text: ret } : undefined;
  }
  if (!MEMBER_PRESERVING_UTILITIES.has(name.text)) return undefined;
  const args =
    value.childForFieldName('type_arguments') ??
    value.namedChildren.find((c) => c.type === 'type_arguments') ??
    null;
  const first = args?.namedChildren[0];
  return first !== undefined ? tsAliasTarget(first) : undefined;
}
