/**
 * Phase: policy-dispatch
 *
 * Resolves typed policy-table dispatchers (e.g. viaHop / asChange / asMember +
 * resolveVaultMethod) and their isVaultMethod-guarded proxy callers into direct
 * CALLS edges toward allowed Class methods.
 *
 * @deps    parse
 * @reads   allPaths
 * @writes  graph (CALLS relationships with reason 'policy-table-dispatch' and 'policy-table-proxy')
 * @output  PolicyDispatchOutput
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { ParseOutput } from './parse.js';
import { generateId } from '../../../lib/utils.js';
import { readFileContents } from '../filesystem-walker.js';

export type PolicyRow = Record<string, string | boolean>;

export interface ParsedPolicyTable {
  className: string;
  tableName: string;
  guardName?: string;
  lookupName?: string;
  rows: Map<string, PolicyRow>;
}

export interface PolicyDispatcherSite {
  line: number;
  predicateParam: string;
  predicateExpr: string;
}

export interface PolicyDispatchOutput {
  dispatchEdges: number;
  proxyEdges: number;
  tablesFound: number;
}

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/u;

function countNewlinesBefore(content: string, index: number): number {
  let line = 0;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function skipStringOrComment(src: string, idx: number): number {
  const ch = src[idx];
  if (ch === "'" || ch === '"' || ch === '`') {
    let i = idx + 1;
    while (i < src.length) {
      if (src[i] === '\\') {
        i += 2;
        continue;
      }
      if (src[i] === ch) return i + 1;
      i += 1;
    }
    return src.length;
  }
  if (ch === '/' && src[idx + 1] === '/') {
    const nl = src.indexOf('\n', idx + 2);
    return nl === -1 ? src.length : nl + 1;
  }
  if (ch === '/' && src[idx + 1] === '*') {
    const end = src.indexOf('*/', idx + 2);
    return end === -1 ? src.length : end + 2;
  }
  return idx;
}

function findMatchingDelim(src: string, openIdx: number, openCh: string, closeCh: string): number {
  if (src[openIdx] !== openCh) return -1;
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const next = skipStringOrComment(src, i);
    if (next > i) {
      i = next;
      continue;
    }
    if (src[i] === openCh) depth += 1;
    else if (src[i] === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function splitTopLevel(body: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = 0;
  while (i < body.length) {
    const next = skipStringOrComment(body, i);
    if (next > i) {
      i = next;
      continue;
    }
    const ch = body[i];
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    else if (ch === sep && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const piece = body.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
    i += 1;
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStringOrComment(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      i = skipStringOrComment(src, i);
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseObjectBody(body: string, presets: Map<string, PolicyRow>): PolicyRow {
  const row: PolicyRow = {};
  for (const item of splitTopLevel(body, ',')) {
    const cleaned = stripComments(item).trim();
    if (!cleaned) continue;
    if (cleaned.startsWith('...')) {
      const presetName = cleaned.slice(3).trim();
      const preset = presets.get(presetName);
      if (preset) Object.assign(row, preset);
      continue;
    }
    const colonIdx = cleaned.indexOf(':');
    if (colonIdx === -1) continue;
    const rawKey = cleaned.slice(0, colonIdx).trim();
    const key = rawKey.replace(/^['"]|['"]$/gu, '');
    const rawVal = cleaned.slice(colonIdx + 1).trim();
    if (!/^[A-Za-z_$][\w$]*$/u.test(key)) continue;
    if (rawVal === 'true') row[key] = true;
    else if (rawVal === 'false') row[key] = false;
    else if (
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
    ) {
      row[key] = rawVal.slice(1, -1);
    }
  }
  return row;
}

/** Parse a typed `POLICY = { ... } as const satisfies Record<...>` file into per-method policy rows. */
export function parsePolicyTableSource(content: string): ParsedPolicyTable | null {
  const tableMatch = /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*\{/u.exec(content);
  if (!tableMatch) return null;
  const tableName = tableMatch[1]!;
  const openBraceIdx = tableMatch.index + tableMatch[0].length - 1;
  const closeBraceIdx = findMatchingDelim(content, openBraceIdx, '{', '}');
  if (closeBraceIdx === -1) return null;

  const afterTable = content.slice(closeBraceIdx + 1, closeBraceIdx + 160);
  if (!/^\s*as\s+const\s+satisfies\s+Record</u.test(afterTable)) return null;

  const keyofMatch = /\bkeyof\s+([A-Za-z_$][\w$]*)\b/u.exec(content);
  const className = keyofMatch?.[1];
  if (!className) return null;

  const presets = new Map<string, PolicyRow>();
  const presetRe = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\{([^}]*)\}\s*as\s+const\b/gu;
  for (const m of content.matchAll(presetRe)) {
    if (m.index < openBraceIdx) {
      presets.set(m[1]!, parseObjectBody(m[2]!, presets));
    }
  }

  const rows = new Map<string, PolicyRow>();
  const tableBody = content.slice(openBraceIdx + 1, closeBraceIdx);
  for (const entry of splitTopLevel(tableBody, ',')) {
    const cleaned = stripComments(entry).trim();
    if (!cleaned) continue;
    const colonIdx = cleaned.indexOf(':');
    if (colonIdx === -1) continue;
    const methodName = cleaned
      .slice(0, colonIdx)
      .trim()
      .replace(/^['"]|['"]$/gu, '');
    if (!/^[A-Za-z_$][\w$]*$/u.test(methodName)) continue;
    const val = cleaned.slice(colonIdx + 1).trim();
    if (val.startsWith('{') && val.endsWith('}')) {
      rows.set(methodName, parseObjectBody(val.slice(1, -1), presets));
    } else if (/^[A-Za-z_$][\w$]*$/u.test(val)) {
      const preset = presets.get(val);
      if (preset) rows.set(methodName, { ...preset });
    }
  }

  if (rows.size === 0) return null;

  const guardRe = new RegExp(
    `export\\s+(?:const|function)\\s+([A-Za-z_$][\\w$]*)\\b[^\\n]*Object\\.hasOwn\\(\\s*${tableName}\\b`,
    'u',
  );
  const lookupRe = new RegExp(
    `export\\s+(?:const|function)\\s+([A-Za-z_$][\\w$]*)\\b[^\\n]*\\b${tableName}\\[`,
    'u',
  );

  return {
    className,
    tableName,
    guardName: guardRe.exec(content)?.[1],
    lookupName: lookupRe.exec(content)?.[1],
    rows,
  };
}

/** Safely evaluate a simple arrow predicate (e.g. `p.via !== "internal"`, `p.member === "adds" || p.member === "allow"`). */
export function evaluatePolicyPredicate(paramName: string, expr: string, row: PolicyRow): boolean {
  const evalAtom = (raw: string): boolean => {
    let s = raw.trim();
    while (s.startsWith('(') && s.endsWith(')')) {
      const end = findMatchingDelim(s, 0, '(', ')');
      if (end !== s.length - 1) break;
      s = s.slice(1, -1).trim();
    }
    if (s.includes('||')) {
      const orParts = splitBinaryLogical(s, '||');
      if (orParts.length > 1) return orParts.some(evalAtom);
    }
    const andParts = splitBinaryLogical(s, '&&');
    if (andParts.length > 1) return andParts.every(evalAtom);
    if (s.startsWith('!')) return !evalAtom(s.slice(1));

    const cmpRe = new RegExp(`^${paramName}\\.([A-Za-z_$][\\w$]*)\\s*(===|!==)\\s*(.+)$`, 'u');
    const cmp = cmpRe.exec(s);
    if (!cmp) return false;
    const field = cmp[1]!;
    const op = cmp[2]!;
    const rawLit = cmp[3]!.trim();
    let expected: string | boolean | undefined | null;
    if (rawLit === 'undefined') expected = undefined;
    else if (rawLit === 'null') expected = null;
    else if (rawLit === 'true') expected = true;
    else if (rawLit === 'false') expected = false;
    else if (
      (rawLit.startsWith('"') && rawLit.endsWith('"')) ||
      (rawLit.startsWith("'") && rawLit.endsWith("'"))
    ) {
      expected = rawLit.slice(1, -1);
    } else {
      return false;
    }
    const actual = Object.prototype.hasOwnProperty.call(row, field) ? row[field] : undefined;
    return op === '===' ? actual === expected : actual !== expected;
  };

  return evalAtom(expr);
}

function splitBinaryLogical(expr: string, op: '||' | '&&'): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let i = 0;
  while (i < expr.length) {
    const next = skipStringOrComment(expr, i);
    if (next > i) {
      i = next;
      continue;
    }
    const ch = expr[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (parenDepth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i).trim());
      start = i + op.length;
      i += op.length;
      continue;
    }
    i += 1;
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Extract policy dispatcher sites calling a local Reflect.get resolver with an inline predicate arrow. */
export function extractPolicyDispatchers(
  content: string,
  table: ParsedPolicyTable,
): PolicyDispatcherSite[] {
  if (!content.includes('Reflect.get(')) return [];
  if (
    !content.includes(table.tableName) &&
    (!table.lookupName || !content.includes(table.lookupName))
  ) {
    return [];
  }

  const helperNames = new Set<string>();
  const fnDeclRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)[^{]*\{/gu;
  for (const m of content.matchAll(fnDeclRe)) {
    const openBraceIdx = m.index + m[0].length - 1;
    const closeBraceIdx = findMatchingDelim(content, openBraceIdx, '{', '}');
    if (closeBraceIdx === -1) continue;
    const body = content.slice(openBraceIdx, closeBraceIdx + 1);
    if (body.includes('Reflect.get(')) helperNames.add(m[1]!);
  }
  if (helperNames.size === 0) return [];

  const sites: PolicyDispatcherSite[] = [];
  for (const helper of helperNames) {
    const callRe = new RegExp(`\\b${helper}\\s*\\(`, 'gu');
    for (const m of content.matchAll(callRe)) {
      // Skip the function declaration itself if matched accidentally.
      const before = content.slice(Math.max(0, m.index - 16), m.index);
      if (/\bfunction\s*$/u.test(before)) continue;
      const openParenIdx = m.index + m[0].length - 1;
      const closeParenIdx = findMatchingDelim(content, openParenIdx, '(', ')');
      if (closeParenIdx === -1) continue;
      const args = splitTopLevel(content.slice(openParenIdx + 1, closeParenIdx), ',');
      if (args.length === 0) continue;
      const lastArg = args[args.length - 1]!.trim();
      const arrow = /^\(?\s*([A-Za-z_$][\w$]*)\s*(?::[^)=]+)?\)?\s*=>\s*([\s\S]+)$/u.exec(lastArg);
      if (!arrow) continue;
      const expr = arrow[2]!.trim();
      if (expr.startsWith('{')) continue;
      sites.push({
        line: countNewlinesBefore(content, m.index),
        predicateParam: arrow[1]!,
        predicateExpr: expr,
      });
    }
  }
  return sites;
}

function buildCallableSpanIndex(
  graph: PipelineContext['graph'],
): Map<string, Array<{ id: string; name: string; startLine: number; endLine: number }>> {
  const byFile = new Map<
    string,
    Array<{ id: string; name: string; startLine: number; endLine: number }>
  >();
  for (const node of graph.iterNodes()) {
    if (node.label !== 'Function' && node.label !== 'Method') continue;
    const filePath = node.properties.filePath;
    const name = node.properties.name;
    const startLine = node.properties.startLine;
    const endLine = node.properties.endLine;
    if (
      typeof filePath !== 'string' ||
      typeof name !== 'string' ||
      typeof startLine !== 'number' ||
      typeof endLine !== 'number'
    ) {
      continue;
    }
    let list = byFile.get(filePath);
    if (list === undefined) {
      list = [];
      byFile.set(filePath, list);
    }
    list.push({ id: node.id, name, startLine, endLine });
  }
  return byFile;
}

function findEnclosingNamedCallable(
  byFile: Map<string, Array<{ id: string; name: string; startLine: number; endLine: number }>>,
  filePath: string,
  line0: number,
): { id: string; name: string } | undefined {
  const entries = byFile.get(filePath);
  if (entries === undefined) return undefined;
  let bestNamed: { id: string; name: string; span: number } | undefined;
  let bestAny: { id: string; name: string; span: number } | undefined;
  for (const entry of entries) {
    if (entry.startLine <= line0 && line0 <= entry.endLine) {
      const span = entry.endLine - entry.startLine;
      const synthetic = /^fn(?:_\d+_\d+)?$/u.test(entry.name);
      if (!synthetic && (bestNamed === undefined || span < bestNamed.span)) {
        bestNamed = { id: entry.id, name: entry.name, span };
      }
      if (bestAny === undefined || span < bestAny.span) {
        bestAny = { id: entry.id, name: entry.name, span };
      }
    }
  }
  if (bestNamed) return { id: bestNamed.id, name: bestNamed.name };
  return bestAny ? { id: bestAny.id, name: bestAny.name } : undefined;
}

export const policyDispatchPhase: PipelinePhase<PolicyDispatchOutput> = {
  name: 'policy-dispatch',
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<PolicyDispatchOutput> {
    const { allPaths } = getPhaseOutput<ParseOutput>(deps, 'parse');
    const candidatePaths = allPaths.filter(
      (p) =>
        SOURCE_EXT_RE.test(p) &&
        !p.includes('node_modules') &&
        !p.includes('/test/') &&
        !p.includes('/tests/') &&
        !p.includes('.test.') &&
        !p.includes('.spec.') &&
        !p.includes('__'),
    );
    if (candidatePaths.length === 0) {
      return { dispatchEdges: 0, proxyEdges: 0, tablesFound: 0 };
    }

    const fileContents = await readFileContents(ctx.repoPath, candidatePaths);
    const tables: ParsedPolicyTable[] = [];
    for (const [, content] of fileContents) {
      if (!content.includes('satisfies Record<')) continue;
      const parsed = parsePolicyTableSource(content);
      if (parsed) tables.push(parsed);
    }
    if (tables.length === 0) {
      return { dispatchEdges: 0, proxyEdges: 0, tablesFound: 0 };
    }

    // Pass B: resolve target Class -> Method nodes from ctx.graph.
    const classIdsByName = new Map<string, Set<string>>();
    for (const node of ctx.graph.iterNodes()) {
      if (node.label !== 'Class' || typeof node.properties.name !== 'string') continue;
      let ids = classIdsByName.get(node.properties.name);
      if (ids === undefined) {
        ids = new Set();
        classIdsByName.set(node.properties.name, ids);
      }
      ids.add(node.id);
    }

    const methodsByClass = new Map<string, Map<string, string>>();
    for (const table of tables) {
      if (methodsByClass.has(table.className)) continue;
      const classIds = classIdsByName.get(table.className);
      const methodMap = new Map<string, string>();
      if (classIds && classIds.size > 0) {
        for (const rel of ctx.graph.iterRelationships()) {
          if (rel.type !== 'HAS_METHOD' || !classIds.has(rel.sourceId)) continue;
          const mNode = ctx.graph.getNode(rel.targetId);
          if (mNode && typeof mNode.properties.name === 'string') {
            methodMap.set(mNode.properties.name, mNode.id);
          }
        }
      }
      methodsByClass.set(table.className, methodMap);
    }

    const callableIndex = buildCallableSpanIndex(ctx.graph);
    const seenEdges = new Set<string>();
    const emitCallEdge = (sourceId: string, targetId: string, reason: string): boolean => {
      const key = `${sourceId}->${targetId}::${reason}`;
      if (seenEdges.has(key)) return false;
      seenEdges.add(key);
      ctx.graph.addRelationship({
        id: generateId('CALLS', key),
        sourceId,
        targetId,
        type: 'CALLS',
        confidence: 0.9,
        reason,
      });
      return true;
    };

    let dispatchEdges = 0;
    let proxyEdges = 0;

    for (const table of tables) {
      const methodIdByName = methodsByClass.get(table.className);
      if (!methodIdByName || methodIdByName.size === 0) continue;

      const dispatcherMap = new Map<
        string,
        { id: string; name: string; filePath: string; allowedMethodIds: string[] }
      >();

      // Pass C: dispatchers calling Reflect.get helper with policy predicates.
      for (const [filePath, content] of fileContents) {
        const sites = extractPolicyDispatchers(content, table);
        if (sites.length === 0) continue;
        for (const site of sites) {
          const caller = findEnclosingNamedCallable(callableIndex, filePath, site.line);
          const dispatcherId = caller?.id ?? generateId('File', filePath);
          const dispatcherName = caller?.name;
          if (!dispatcherName || !ctx.graph.getNode(dispatcherId)) continue;

          const allowedMethodIds: string[] = [];
          for (const [methodName, row] of table.rows) {
            if (!evaluatePolicyPredicate(site.predicateParam, site.predicateExpr, row)) continue;
            const methodId = methodIdByName.get(methodName);
            if (methodId) {
              allowedMethodIds.push(methodId);
              if (emitCallEdge(dispatcherId, methodId, 'policy-table-dispatch')) dispatchEdges += 1;
            }
          }
          if (allowedMethodIds.length > 0) {
            dispatcherMap.set(dispatcherId, {
              id: dispatcherId,
              name: dispatcherName,
              filePath,
              allowedMethodIds,
            });
          }
        }
      }

      // Pass D: isVaultMethod-guarded proxy callers delegating to discovered dispatchers.
      if (!table.guardName || dispatcherMap.size === 0) continue;
      const guardCallToken = `${table.guardName}(`;
      const dispatchers = [...dispatcherMap.values()];

      for (const [filePath, content] of fileContents) {
        if (!content.includes(guardCallToken)) continue;
        for (const disp of dispatchers) {
          if (filePath === disp.filePath) continue;
          const callRe = new RegExp(`\\.${disp.name}\\s*\\(`, 'gu');
          for (const m of content.matchAll(callRe)) {
            const line0 = countNewlinesBefore(content, m.index);
            const proxyCaller = findEnclosingNamedCallable(callableIndex, filePath, line0);
            const proxyCallerId = proxyCaller?.id ?? generateId('File', filePath);
            if (!ctx.graph.getNode(proxyCallerId)) continue;
            if (emitCallEdge(proxyCallerId, disp.id, 'policy-table-proxy')) proxyEdges += 1;
            for (const methodId of disp.allowedMethodIds) {
              if (emitCallEdge(proxyCallerId, methodId, 'policy-table-dispatch'))
                dispatchEdges += 1;
            }
          }
        }
      }
    }

    return { dispatchEdges, proxyEdges, tablesFound: tables.length };
  },
};
