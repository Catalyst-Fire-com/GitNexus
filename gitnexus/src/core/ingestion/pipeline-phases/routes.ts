/**
 * Phase: routes
 *
 * Builds the route registry (Next.js, Expo, PHP, Laravel, decorator-based)
 * and creates Route graph nodes + HANDLES_ROUTE edges.
 * Also links middleware, processes fetch() calls, and scans HTML templates.
 *
 * @deps    parse
 * @reads   allPaths, allExtractedRoutes, allDecoratorRoutes, allFetchCalls
 * @writes  graph (Route nodes, HANDLES_ROUTE, FETCHES_FROM edges)
 * @output  routeRegistry, handlerContents
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { ParseOutput } from './parse.js';
import { isBladeTemplateFilename } from 'gitnexus-shared';
import { nextjsFileToRouteURL, normalizeFetchURL } from '../route-extractors/nextjs.js';
import { expoFileToRouteURL } from '../route-extractors/expo.js';
import { phpFileToRouteURL } from '../route-extractors/php.js';
import {
  extractJsonResponseHelpers,
  extractResponseShapes,
  extractPHPResponseShapes,
  type JsonResponseHelperSpec,
} from '../route-extractors/response-shapes.js';
import {
  extractMiddlewareChain,
  extractNextjsMiddlewareConfig,
  compileMatcher,
  compiledMatcherMatchesRoute,
} from '../route-extractors/middleware.js';
import { processNextjsFetchRoutes } from '../call-processor.js';
import { reconcileDispatchGuardRoutes } from '../route-extractors/dispatch-guard.js';
import { DATA_ROUTE_TABLE_SOURCE } from '../route-extractors/data-route-table.js';
import {
  normalizeExtractedRoutePath,
  normalizeRouteMethod,
  routeNodeKey,
} from '../route-extractors/route-path.js';
import { generateId } from '../../../lib/utils.js';
import { readFileContents } from '../filesystem-walker.js';
import { isDev } from '../utils/env.js';
import { isTestFilePath } from '../utils/test-file-path.js';

import { logger } from '../../logger.js';
const EXPO_NAV_PATTERNS = [
  /router\.(push|replace|navigate)\(\s*['"`]([^'"`]+)['"`]/g,
  /<Link\s+[^>]*href=\s*['"`]([^'"`]+)['"`]/g,
];

export interface RouteEntry {
  filePath: string;
  source: string;
  /**
   * The route's URL path (leading-slash, prefix-joined). This is the Route
   * node's `name`. Stored explicitly because the registry is keyed by the
   * `(method, url)` identity (`routeNodeKey`), so the key is no longer the URL
   * — downstream URL consumers (middleware/fetch matching) read this instead.
   */
  url: string;
  /**
   * HTTP verb for this route when ingestion knows it structurally
   * (Spring/Laravel framework routes and decorator routes carry
   * `httpMethod`; filesystem-derived routes — Next.js/Expo/PHP file
   * routes — do not, so this stays undefined for them). Persisted onto
   * the Route node so downstream contract extraction can read the verb
   * from the graph instead of re-parsing the handler source.
   */
  method?: string;
}

export interface RoutesOutput {
  routeRegistry: Map<string, RouteEntry>;
}

export interface TemplateFetchCall {
  filePath: string;
  fetchURL: string;
  lineNumber: number;
}

function handlerSymbolContent(
  content: string,
  handlerNode: { properties: Record<string, unknown> } | undefined,
): string | undefined {
  if (handlerNode === undefined) return undefined;
  const startLine = handlerNode.properties.startLine;
  const endLine = handlerNode.properties.endLine;
  if (
    typeof startLine !== 'number' ||
    typeof endLine !== 'number' ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 0 ||
    endLine < startLine
  ) {
    return undefined;
  }
  return content
    .split(/\r?\n/)
    .slice(startLine, endLine + 1)
    .join('\n');
}

const ROUTE_REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'in',
  'instanceof',
  'new',
  'else',
  'do',
]);

function skipRouteRegexLiteral(content: string, slashIdx: number): number {
  let inCharClass = false;
  for (let k = slashIdx + 1; k < content.length; k++) {
    const c = content[k];
    if (c === '\\') {
      k++;
      continue;
    }
    if (c === '\n' || c === '\r') return slashIdx;
    if (c === '[') {
      inCharClass = true;
      continue;
    }
    if (c === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (c === '/' && !inCharClass) return k;
  }
  return slashIdx;
}

function skipJsSpacesAndComments(content: string, idx: number): number {
  let p = idx;
  while (p < content.length) {
    const c = content[p];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      p++;
      continue;
    }
    if (c === '/' && content[p + 1] === '/') {
      p += 2;
      while (p < content.length && content[p] !== '\n') p++;
      continue;
    }
    if (c === '/' && content[p + 1] === '*') {
      const end = content.indexOf('*/', p + 2);
      p = end === -1 ? content.length : end + 2;
      continue;
    }
    break;
  }
  return p;
}

/**
 * Scan from an opening delimiter (`(` or `{`) to its matching closing delimiter,
 * respecting JS/TS strings, template `${...}` interpolations, comments, and regexes.
 */
function scanBalancedJsDelimiter(content: string, openIdx: number, openCh: '(' | '{'): number {
  const closeCh = openCh === '(' ? ')' : '}';
  let depth = 0;
  let inString: string | null = null;
  let canStartRegex = true;
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  for (let i = openIdx; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (inString === '`' && ch === '$' && content[i + 1] === '{') {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        inString = null;
        canStartRegex = true;
        i++;
        continue;
      }
      if (ch === inString) {
        inString = null;
        canStartRegex = false;
      }
      continue;
    }
    if (ch === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2);
      i = end === -1 ? content.length - 1 : end + 1;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = skipRouteRegexLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      canStartRegex = false;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      if (openCh === '{') depth++;
      canStartRegex = true;
      continue;
    }
    if (ch === '}') {
      braceDepth--;
      if (
        templateBraceDepths.length > 0 &&
        braceDepth === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop();
        inString = '`';
        continue;
      }
      if (openCh === '{') {
        depth--;
        if (depth === 0) return i;
      }
      canStartRegex = true;
      continue;
    }
    if (openCh === '(') {
      if (ch === '(') {
        depth++;
        canStartRegex = true;
        continue;
      }
      if (ch === ')') {
        depth--;
        if (depth === 0) return i;
        canStartRegex = false;
        continue;
      }
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[a-zA-Z0-9_$]/.test(content[end])) end++;
      canStartRegex = ROUTE_REGEX_PREFIX_KEYWORDS.has(content.slice(i, end));
      i = end - 1;
      continue;
    }
    if ('([,;:?=!&|~^+-*%<>'.includes(ch)) {
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = false;
    }
  }
  return -1;
}

/** Scan a single-statement `if (...)` body (without outer `{...}`) until its terminating `;` or newline. */
function scanSingleStatementEnd(content: string, startIdx: number): number {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inString: string | null = null;
  let canStartRegex = true;

  for (let i = startIdx; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inString) {
        inString = null;
        canStartRegex = false;
      }
      continue;
    }
    if (ch === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) return i;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2);
      i = end === -1 ? content.length - 1 : end + 1;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = skipRouteRegexLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      canStartRegex = false;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ';' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      return i + 1;
    } else if (ch === '\n' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const trimmed = content.slice(startIdx, i).trim();
      if (trimmed.length > 0 && !/[(\[{,+\-*/?:=&|]$/.test(trimmed)) {
        return i;
      }
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[a-zA-Z0-9_$]/.test(content[end])) end++;
      canStartRegex = ROUTE_REGEX_PREFIX_KEYWORDS.has(content.slice(i, end));
      i = end - 1;
    } else if ('([,;:?=!&|~^+-*%<>{'.includes(ch)) {
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = false;
    }
  }
  return content.length;
}

/** Extract the `if (...) { ... }` or single-statement `if (...) stmt` starting at `ifStart`. */
function extractIfStatementRange(
  content: string,
  ifStart: number,
  openParenIdx: number,
): [number, number] | undefined {
  const closeParenIdx = scanBalancedJsDelimiter(content, openParenIdx, '(');
  if (closeParenIdx === -1) return undefined;
  const bodyStart = skipJsSpacesAndComments(content, closeParenIdx + 1);
  if (bodyStart >= content.length) return undefined;
  if (content[bodyStart] === '{') {
    const closeBraceIdx = scanBalancedJsDelimiter(content, bodyStart, '{');
    if (closeBraceIdx === -1) return undefined;
    return [ifStart, closeBraceIdx + 1];
  }
  return [ifStart, scanSingleStatementEnd(content, bodyStart)];
}

/** Extract a `switch` `case` arm starting after `:` up to the next top-level `case`/`default`/`}`. */
function extractSwitchCaseRange(
  content: string,
  caseStart: number,
  colonIdx: number,
): [number, number] {
  let braceDepth = 0;
  let parenDepth = 0;
  let inString: string | null = null;
  let canStartRegex = true;

  for (let i = colonIdx + 1; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inString) {
        inString = null;
        canStartRegex = false;
      }
      continue;
    }
    if (ch === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2);
      i = end === -1 ? content.length - 1 : end + 1;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = skipRouteRegexLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      canStartRegex = false;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      canStartRegex = true;
      continue;
    }
    if (ch === '}') {
      if (braceDepth === 0) return [caseStart, i];
      braceDepth--;
      canStartRegex = true;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      canStartRegex = true;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      canStartRegex = false;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && /[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[a-zA-Z0-9_$]/.test(content[end])) end++;
      const word = content.slice(i, end);
      if (
        (word === 'case' && /\s/.test(content[end] ?? '')) ||
        (word === 'default' && content[skipJsSpacesAndComments(content, end)] === ':')
      ) {
        return [caseStart, i];
      }
      canStartRegex = ROUTE_REGEX_PREFIX_KEYWORDS.has(word);
      i = end - 1;
      continue;
    }
    if ('([,;:?=!&|~^+-*%<>'.includes(ch)) canStartRegex = true;
    else if (!/\s/.test(ch)) canStartRegex = false;
  }
  return [caseStart, content.length];
}

function conditionMatchesMethod(condText: string, method?: string): boolean {
  if (!method) return true;
  const verbs = new Set<string>();
  const verbPattern = /(['"`])(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\1/gi;
  let m: RegExpExecArray | null;
  while ((m = verbPattern.exec(condText)) !== null) {
    verbs.add(m[2].toUpperCase());
  }
  return verbs.size === 0 || verbs.has(method.toUpperCase());
}

/** Find the enclosing `if (` header containing `pos`, if `pos` sits in its condition. */
function findEnclosingIfHeader(
  content: string,
  pos: number,
): { ifStart: number; openParenIdx: number } | undefined {
  let parenDepth = 0;
  let inString: string | null = null;
  const limit = Math.max(0, pos - 600);

  for (let i = pos - 1; i >= limit; i--) {
    const ch = content[i];
    if (inString) {
      if (ch === inString && content[i - 1] !== '\\') inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      continue;
    }
    if (ch === ')') {
      parenDepth++;
      continue;
    }
    if (ch === '(') {
      if (parenDepth > 0) {
        parenDepth--;
        continue;
      }
      // Check if preceded by `if` keyword (not `else if` split — `if` itself starts at `if`)
      let kwEnd = i - 1;
      while (kwEnd >= limit && /\s/.test(content[kwEnd])) kwEnd--;
      if (
        kwEnd >= 1 &&
        content[kwEnd] === 'f' &&
        content[kwEnd - 1] === 'i' &&
        (kwEnd - 2 < 0 || !/[a-zA-Z0-9_$]/.test(content[kwEnd - 2]))
      ) {
        return { ifStart: kwEnd - 1, openParenIdx: i };
      }
      return undefined;
    }
    if ((ch === '{' || ch === ';') && parenDepth === 0) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Narrow a shared handler/file source down to the branch(es) serving `(url, method)`
 * so response-shape extraction only inspects the route's own responses instead
 * of every sibling route in a single dispatcher file/function.
 */
function extractRouteBranchContent(
  content: string,
  url: string,
  method?: string,
  relLine?: number,
): string | undefined {
  const ranges: Array<[number, number]> = [];

  // Pass 1: Match literal URL comparisons (`if (... '/api/me' ...)`, `case '/api/me':`,
  // or `app.get('/api/me', ...)`). Finds all branches for the URL even when
  // dedup recorded an earlier method-guard line.
  const literalPattern = new RegExp(`(['"\`])${escapeRegex(url)}\\1`, 'g');
  let match: RegExpExecArray | null;
  while ((match = literalPattern.exec(content)) !== null) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;

    // Check `case '/path':`
    const lineStart = content.lastIndexOf('\n', matchStart - 1) + 1;
    const beforeOnLine = content.slice(lineStart, matchStart);
    const caseMatch = /\bcase\s+$/.exec(beforeOnLine);
    if (caseMatch) {
      const colonIdx = skipJsSpacesAndComments(content, matchEnd);
      if (content[colonIdx] === ':') {
        ranges.push(extractSwitchCaseRange(content, lineStart + caseMatch.index, colonIdx));
        continue;
      }
    }

    // Check `app.get('/path', ...)` / `router.post('/path', ...)`
    const callPrefix = content.slice(Math.max(0, matchStart - 40), matchStart);
    const routerCallMatch = /\.(get|post|put|patch|delete|head|options|all|use)\s*\(\s*$/i.exec(
      callPrefix,
    );
    if (routerCallMatch) {
      const callVerb = routerCallMatch[1].toUpperCase();
      if (method && callVerb !== 'ALL' && callVerb !== 'USE' && callVerb !== method.toUpperCase()) {
        continue;
      }
      const openParenIdx = content.lastIndexOf('(', matchStart);
      if (openParenIdx !== -1) {
        const closeParenIdx = scanBalancedJsDelimiter(content, openParenIdx, '(');
        if (closeParenIdx !== -1) {
          ranges.push([openParenIdx, closeParenIdx + 1]);
          continue;
        }
      }
    }

    // Check `if (... pathname === '/path' ...)`
    const ifHeader = findEnclosingIfHeader(content, matchStart);
    if (ifHeader) {
      const beforeMatch = content.slice(Math.max(0, matchStart - 8), matchStart).trimEnd();
      const afterMatch = content
        .slice(matchEnd, Math.min(content.length, matchEnd + 8))
        .trimStart();
      if (beforeMatch.endsWith('!=') || afterMatch.startsWith('!=')) {
        continue;
      }
      const closeParenIdx = scanBalancedJsDelimiter(content, ifHeader.openParenIdx, '(');
      if (closeParenIdx === -1) continue;
      const condText = content.slice(ifHeader.openParenIdx, closeParenIdx + 1);
      if (!conditionMatchesMethod(condText, method)) continue;

      const range = extractIfStatementRange(content, ifHeader.ifStart, ifHeader.openParenIdx);
      if (range) ranges.push(range);
    }
  }

  // Pass 2: Fallback by line number for regex / constant-folded dispatch guards.
  if (ranges.length === 0 && relLine !== undefined && relLine >= 1) {
    const lines = content.split(/\r?\n/);
    if (relLine <= lines.length) {
      let lineOffset = 0;
      for (let i = 0; i < relLine - 1; i++) {
        lineOffset += lines[i].length + 1;
      }
      const searchStart = Math.max(
        0,
        lineOffset -
          lines
            .slice(Math.max(0, relLine - 5), relLine - 1)
            .reduce((acc, l) => acc + l.length + 1, 0),
      );
      const lineEnd = Math.min(content.length, lineOffset + lines[relLine - 1].length);
      const windowText = content.slice(searchStart, lineEnd);

      const caseOnLine = /\bcase\b/.exec(lines[relLine - 1]);
      if (caseOnLine) {
        const caseStart = lineOffset + caseOnLine.index;
        const colonIdx = lines[relLine - 1].indexOf(':', caseOnLine.index);
        if (colonIdx !== -1) {
          ranges.push(extractSwitchCaseRange(content, caseStart, lineOffset + colonIdx));
        }
      } else {
        const ifMatches = [...windowText.matchAll(/\bif\s*\(/g)];
        const lastIf = ifMatches[ifMatches.length - 1];
        if (lastIf && lastIf.index !== undefined) {
          const ifStart = searchStart + lastIf.index;
          const openParenIdx = ifStart + lastIf[0].length - 1;
          const range = extractIfStatementRange(content, ifStart, openParenIdx);
          if (range && range[1] >= lineOffset) {
            ranges.push(range);
          }
        }
      }
    }
  }

  if (ranges.length === 0) return undefined;

  // Deduplicate contained/overlapping ranges in document order.
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const deduped: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const prev = deduped[deduped.length - 1];
    if (prev && start >= prev[0] && end <= prev[1]) continue;
    if (prev && start < prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      deduped.push([start, end]);
    }
  }
  return deduped.map(([start, end]) => content.slice(start, end)).join('\n');
}

const TEMPLATE_URL_PATTERNS: readonly RegExp[] = [
  /\b(?:action|href)\s*=\s*["']([^"']+)["']/gi,
  /\burl\s*:\s*["']([^"']+)["'](?!\s*\+)/g,
  // Laravel asset() points at static assets, not application routes; keep it
  // out of route matching so asset paths cannot collide with real route URLs.
  /\{\{[\s\S]{0,200}?\burl\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?\}\}/g,
  /\{!![\s\S]{0,200}?\burl\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?!\}/g,
];

const TEMPLATE_NAMED_ROUTE_PATTERNS: readonly RegExp[] = [
  // Parameterless Laravel route('name') helpers can be resolved from extracted
  // route names. Parameterized helpers are intentionally deferred because they
  // require binding runtime values onto route placeholders.
  /\{\{[\s\S]{0,200}?\broute\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?\}\}/g,
  /\{!![\s\S]{0,200}?\broute\(\s*["']([^"']+)["']\s*\)[\s\S]{0,200}?!\}/g,
];

function hasRouteParameters(routeUrl: string): boolean {
  return /\{[^}]+\}/.test(routeUrl);
}

export const isTemplateRouteCandidate = (filePath: string): boolean => {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    normalized.endsWith('.html') ||
    normalized.endsWith('.htm') ||
    normalized.endsWith('.ejs') ||
    normalized.endsWith('.hbs') ||
    isBladeTemplateFilename(normalized)
  );
};

export function extractTemplateStaticFetchCalls(
  filePath: string,
  content: string,
  namedRouteUrls: ReadonlyMap<string, string> = new Map(),
): TemplateFetchCall[] {
  const calls: TemplateFetchCall[] = [];
  const seen = new Set<string>();

  for (const pattern of TEMPLATE_URL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const normalized = normalizeFetchURL(match[1]);
      if (!normalized) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      calls.push({ filePath, fetchURL: normalized, lineNumber: 0 });
    }
  }

  for (const pattern of TEMPLATE_NAMED_ROUTE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const routeUrl = namedRouteUrls.get(match[1]);
      if (!routeUrl) continue;
      if (hasRouteParameters(routeUrl)) continue;
      const normalized = normalizeFetchURL(routeUrl);
      if (!normalized) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      calls.push({ filePath, fetchURL: normalized, lineNumber: 0 });
    }
  }

  return calls;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const routesPhase: PipelinePhase<RoutesOutput> = {
  name: 'routes',
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<RoutesOutput> {
    const {
      allPaths,
      allFetchCalls: parseFetchCalls,
      allFetchWrapperDefs,
      allExtractedRoutes,
      allDecoratorRoutes,
      routeHandlerSymbols,
    } = getPhaseOutput<ParseOutput>(deps, 'parse');

    // Local copy — routes phase must not mutate upstream ParseOutput
    const allFetchCalls = [...parseFetchCalls];

    const routeRegistry = new Map<string, RouteEntry>();
    /**
     * Registry keys written straight from the file list below, never through
     * `addRoute`. `resolveRouteHandlerSymbols` walks only `extractedRoutes` and
     * `decoratorRoutes`, so it never sees these URLs and its `claimed` set never
     * contains them — which means a handler stamped on one of these keys was
     * resolved for a DIFFERENT route.
     *
     * That is reachable, and it fabricates rather than omits (#3049). A
     * method-agnostic route (`@All`, a Django function view, a verb-less
     * dispatch guard) keys by URL alone via `routeNodeKey`, so it collides with
     * a file-convention route at the same URL. It claims the key unopposed in
     * `claim()`, then loses first-writer-wins here in `addRoute` and is dropped
     * as a duplicate — and without this guard the surviving file-convention node
     * would read that handler and present another application's controller
     * method as its own. `api_impact` is documented to be run BEFORE editing a
     * route handler, so it would answer with a handler from the wrong app.
     *
     * Dropping the losing route is a separate and deliberate consequence of
     * URL-only identity; this only stops the false attribution.
     *
     * Membership is recorded AT the pre-seeding `set`, mirroring `claim()` in
     * call-processor.ts, which writes `claimed` and its result map together
     * rather than re-deriving either by rescanning. Identifying pre-seeded
     * entries by matching `entry.source` against a list of source strings would
     * spell them a second time, away from the sites that produce them — and a
     * fourth pre-seeded source added later would then reopen #3049 in silence.
     * `addRoute` deliberately does NOT record here: its routes ARE
     * handler-resolved, so suppressing them would widen the guard into a bug of
     * its own.
     *
     * Each `add` below sits inside its own `!routeRegistry.has(key)` gate, as
     * every `routeRegistry.set` in this phase does: the map is write-once per
     * key, so a losing candidate cannot record a key it did not claim and no
     * later writer can take a recorded key away. Key-membership is therefore
     * equivalent to source-matching by construction — pre-seeded routes carry no
     * verb and `routeNodeKey(undefined, url) === url` — which is why the
     * two-candidates-one-URL case needs no fixture to settle it.
     */
    const preSeededKeys = new Set<string>();

    // Detect Expo Router app/ roots vs Next.js app/ roots (monorepo-safe)
    const expoAppRoots = new Set<string>();
    const nextjsAppRoots = new Set<string>();
    const expoAppPaths = new Set<string>();
    for (const p of allPaths) {
      const norm = p.replace(/\\/g, '/');
      const appIdx = norm.lastIndexOf('app/');
      if (appIdx < 0) continue;
      const root = norm.slice(0, appIdx + 4);
      if (/\/_layout\.(tsx?|jsx?)$/.test(norm)) expoAppRoots.add(root);
      if (/\/page\.(tsx?|jsx?)$/.test(norm)) nextjsAppRoots.add(root);
    }
    for (const root of nextjsAppRoots) expoAppRoots.delete(root);
    if (expoAppRoots.size > 0) {
      for (const p of allPaths) {
        const norm = p.replace(/\\/g, '/');
        const appIdx = norm.lastIndexOf('app/');
        if (appIdx >= 0 && expoAppRoots.has(norm.slice(0, appIdx + 4))) expoAppPaths.add(p);
      }
    }

    // One writer for every pre-seeded route, so recording membership cannot be
    // forgotten. Inlining `has` / `set` / `add` at each site made the invariant
    // a convention three call sites had to remember — and a fourth source that
    // forgot the `add` would reopen #3049 exactly as silently as the source-set
    // it replaced. This is the shape `claim()` in call-processor.ts uses for the
    // same reason: one helper writes the collection and its key set together.
    const preSeed = (url: string, entry: Omit<RouteEntry, 'url'>): boolean => {
      if (routeRegistry.has(url)) return false;
      routeRegistry.set(url, { ...entry, url });
      preSeededKeys.add(url);
      return true;
    };

    for (const p of allPaths) {
      if (isTestFilePath(p)) continue;
      if (expoAppPaths.has(p)) {
        const expoURL = expoFileToRouteURL(p);
        if (expoURL && preSeed(expoURL, { filePath: p, source: 'expo-filesystem-route' })) {
          continue;
        }
      }
      const nextjsURL = nextjsFileToRouteURL(p);
      if (nextjsURL && preSeed(nextjsURL, { filePath: p, source: 'nextjs-filesystem-route' })) {
        continue;
      }
      if (p.endsWith('.php')) {
        const phpURL = phpFileToRouteURL(p);
        if (phpURL) preSeed(phpURL, { filePath: p, source: 'php-file-route' });
      }
    }

    let duplicateRoutes = 0;
    const namedRouteRegistry = new Map<string, string>();
    const routeLineNumbers = new Map<string, number>();
    // Routes are keyed by their `(method, url)` identity (#2289): a same-URL
    // multi-verb pair (`GET /x` + `POST /x`) is two entries, not one. Method-less
    // / wildcard routes key by URL (see `routeNodeKey`), so filesystem/resource
    // routes stay byte-identical. A true duplicate (same method AND url) is still
    // dropped.
    const addRoute = (url: string, entry: Omit<RouteEntry, 'url'>, lineNumber?: number) => {
      const key = routeNodeKey(entry.method, url);
      if (routeRegistry.has(key)) {
        duplicateRoutes++;
        return;
      }
      routeRegistry.set(key, { ...entry, url });
      if (typeof lineNumber === 'number' && Number.isInteger(lineNumber) && lineNumber > 0) {
        routeLineNumbers.set(key, lineNumber);
      }
    };
    for (const route of allExtractedRoutes) {
      if (!route.routePath || isTestFilePath(route.filePath)) continue;
      const routeUrl = normalizeExtractedRoutePath(route.routePath, route.prefix);
      addRoute(
        routeUrl,
        {
          filePath: route.filePath,
          source: 'framework-route',
          method: normalizeRouteMethod(route.httpMethod),
        },
        route.lineNumber,
      );
      if (route.routeName && !namedRouteRegistry.has(route.routeName)) {
        namedRouteRegistry.set(route.routeName, routeUrl);
      }
    }
    // A dispatch-guard route observed WITHOUT a verb is dropped when the same
    // URL is claimed WITH one anywhere in the repo — the split route-table
    // idiom, which no single file can reconcile. Framework routes are untouched;
    // their verb-less form is a declaration, not a weaker observation.
    for (const dr of reconcileDispatchGuardRoutes(allDecoratorRoutes)) {
      if (isTestFilePath(dr.filePath)) continue;
      const url = normalizeExtractedRoutePath(dr.routePath, dr.prefix ?? null);
      const method = normalizeRouteMethod(dr.httpMethod);
      const routeKey = routeNodeKey(method, url);
      // A data-table entry is only a provider route once its static handler has
      // been proven. Other route sources retain their historical fallback.
      if (dr.source === DATA_ROUTE_TABLE_SOURCE && !routeHandlerSymbols.has(routeKey)) continue;
      addRoute(
        url,
        {
          filePath: dr.filePath,
          // A route extracted from a file's own AST is usually a decorator; a
          // dispatch guard is the same transport with different provenance, and
          // says so (`ExtractedDecoratorRoute.source`).
          source: dr.source ?? `decorator-${dr.decoratorName}`,
          method,
        },
        dr.lineNumber,
      );
    }

    let handlerContents: Map<string, string> | undefined;
    if (routeRegistry.size > 0) {
      // Resolve once so content attribution, the route stamp, and the edge use
      // the same live graph node. Pre-seeded routes never own handler symbols.
      const routes = [...routeRegistry].map(([routeKey, entry]) => {
        const id = preSeededKeys.has(routeKey) ? undefined : routeHandlerSymbols.get(routeKey);
        const node = id ? ctx.graph.getNode(id) : undefined;
        const handlerSymbol = id && node ? { id, node } : undefined;
        const resolvedPath =
          entry.source === DATA_ROUTE_TABLE_SOURCE
            ? handlerSymbol?.node.properties.filePath
            : undefined;
        const handlerPath = typeof resolvedPath === 'string' ? resolvedPath : entry.filePath;
        return { routeKey, entry, handlerSymbol, handlerPath };
      });
      handlerContents = await readFileContents(
        ctx.repoPath,
        routes.map(({ handlerPath }) => handlerPath),
      );

      const symbolRouteCounts = new Map<string, number>();
      const unsymbolizedFileCounts = new Map<string, number>();
      for (const { handlerSymbol, handlerPath } of routes) {
        if (handlerSymbol && handlerSymbol.node.properties.filePath === handlerPath) {
          symbolRouteCounts.set(
            handlerSymbol.id,
            (symbolRouteCounts.get(handlerSymbol.id) ?? 0) + 1,
          );
        } else {
          unsymbolizedFileCounts.set(
            handlerPath,
            (unsymbolizedFileCounts.get(handlerPath) ?? 0) + 1,
          );
        }
      }

      const jsonHelpersByFile = new Map<string, ReadonlyMap<string, JsonResponseHelperSpec>>();

      for (const { routeKey, entry, handlerSymbol, handlerPath } of routes) {
        const { source: routeSource, method: routeMethod, url } = entry;
        const content = handlerContents.get(handlerPath);
        const handlerSymbolId = handlerSymbol?.id;
        let jsonHelpers: ReadonlyMap<string, JsonResponseHelperSpec> | undefined;
        if (content && !handlerPath.endsWith('.php')) {
          jsonHelpers = jsonHelpersByFile.get(handlerPath);
          if (jsonHelpers === undefined) {
            jsonHelpers = extractJsonResponseHelpers(content);
            jsonHelpersByFile.set(handlerPath, jsonHelpers);
          }
        }

        const sameFileHandler =
          handlerSymbol && handlerSymbol.node.properties.filePath === handlerPath
            ? handlerSymbol
            : undefined;
        let analysisContent = content;
        let contentStartLine = 1;
        if (content && sameFileHandler) {
          const sliced = handlerSymbolContent(content, sameFileHandler.node);
          if (sliced !== undefined) {
            analysisContent = sliced;
            const startLine = sameFileHandler.node.properties.startLine;
            if (typeof startLine === 'number') contentStartLine = startLine + 1;
          }
        }

        const sharesScope = sameFileHandler
          ? (symbolRouteCounts.get(sameFileHandler.id) ?? 0) > 1
          : (unsymbolizedFileCounts.get(handlerPath) ?? 0) > 1;
        if (analysisContent && sharesScope && entry.source !== DATA_ROUTE_TABLE_SOURCE) {
          const routeLine = routeLineNumbers.get(routeKey);
          const relLine = routeLine !== undefined ? routeLine - contentStartLine + 1 : undefined;
          const branchContent = extractRouteBranchContent(
            analysisContent,
            url,
            routeMethod,
            relLine,
          );
          if (branchContent !== undefined) {
            analysisContent = branchContent;
          }
        }

        const { responseKeys, errorKeys } = analysisContent
          ? handlerPath.endsWith('.php')
            ? extractPHPResponseShapes(analysisContent)
            : extractResponseShapes(analysisContent, jsonHelpers)
          : { responseKeys: undefined, errorKeys: undefined };

        const mwResult = analysisContent ? extractMiddlewareChain(analysisContent) : undefined;
        const middleware = mwResult?.chain;

        const routeNodeId = generateId('Route', routeKey);
        ctx.graph.addNode({
          id: routeNodeId,
          label: 'Route',
          properties: {
            name: url,
            filePath: handlerPath,
            ...(routeMethod ? { method: routeMethod } : {}),
            ...(handlerSymbolId ? { handlerSymbolId } : {}),
            ...(responseKeys ? { responseKeys } : {}),
            ...(errorKeys ? { errorKeys } : {}),
            ...(middleware && middleware.length > 0 ? { middleware } : {}),
          },
        });

        const handlerFileId = generateId('File', handlerPath);
        ctx.graph.addRelationship({
          id: generateId('HANDLES_ROUTE', `${handlerFileId}->${routeNodeId}`),
          sourceId: handlerFileId,
          targetId: routeNodeId,
          type: 'HANDLES_ROUTE',
          confidence: 1.0,
          reason: routeSource,
        });

        // Keep the file edge for existing extractor queries; add the live
        // definition edge for explicit handler-level traversal.
        if (handlerSymbolId) {
          ctx.graph.addRelationship({
            id: generateId('HANDLES_ROUTE', `${handlerSymbolId}->${routeNodeId}`),
            sourceId: handlerSymbolId,
            targetId: routeNodeId,
            type: 'HANDLES_ROUTE',
            confidence: 1.0,
            reason: routeSource,
          });
        }
      }

      if (isDev) {
        logger.info(
          `🗺️ Route registry: ${routeRegistry.size} routes${duplicateRoutes > 0 ? ` (${duplicateRoutes} duplicate URLs skipped)` : ''}`,
        );
      }
    }

    // ── Link Next.js project-level middleware.ts to routes ──
    if (routeRegistry.size > 0) {
      const middlewareCandidates = allPaths.filter(
        (p) =>
          p === 'middleware.ts' ||
          p === 'middleware.js' ||
          p === 'middleware.tsx' ||
          p === 'middleware.jsx' ||
          p === 'src/middleware.ts' ||
          p === 'src/middleware.js' ||
          p === 'src/middleware.tsx' ||
          p === 'src/middleware.jsx',
      );
      if (middlewareCandidates.length > 0) {
        const mwContents = await readFileContents(ctx.repoPath, middlewareCandidates);
        for (const [mwPath, mwContent] of mwContents) {
          const config = extractNextjsMiddlewareConfig(mwContent);
          if (!config) continue;
          const mwLabel =
            config.wrappedFunctions.length > 0 ? config.wrappedFunctions : [config.exportedName];

          const compiled = config.matchers
            .map(compileMatcher)
            .filter((m): m is NonNullable<typeof m> => m !== null);

          let linkedCount = 0;
          for (const [routeKey, entry] of routeRegistry) {
            const matches =
              compiled.length === 0 ||
              compiled.some((cm) => compiledMatcherMatchesRoute(cm, entry.url));
            if (!matches) continue;

            const routeNodeId = generateId('Route', routeKey);
            const existing = ctx.graph.getNode(routeNodeId);
            if (!existing) continue;

            const currentMw = existing.properties.middleware ?? [];
            existing.properties.middleware = [
              ...mwLabel,
              ...currentMw.filter((m) => !mwLabel.includes(m)),
            ];
            linkedCount++;
          }
          if (isDev && linkedCount > 0) {
            logger.info(
              `🛡️ Linked ${mwPath} middleware [${mwLabel.join(', ')}] to ${linkedCount} routes`,
            );
          }
        }
      }
    }

    // Scan HTML/template files for safe static form/link/AJAX URL patterns.
    // Blade stays template-only here; it must not re-enter PHP provider paths.
    const htmlCandidates = allPaths.filter(isTemplateRouteCandidate);
    if (htmlCandidates.length > 0 && routeRegistry.size > 0) {
      const htmlContents = await readFileContents(ctx.repoPath, htmlCandidates);
      for (const [filePath, content] of htmlContents) {
        allFetchCalls.push(
          ...extractTemplateStaticFetchCalls(filePath, content, namedRouteRegistry),
        );
      }
    }

    // ── Extract Expo Router navigation patterns ──
    if (expoAppPaths.size > 0 && routeRegistry.size > 0) {
      const unreadExpoPaths = [...expoAppPaths].filter((p) => !handlerContents?.has(p));
      const extraContents =
        unreadExpoPaths.length > 0
          ? await readFileContents(ctx.repoPath, unreadExpoPaths)
          : new Map<string, string>();
      const allExpoContents = new Map([...(handlerContents ?? new Map()), ...extraContents]);
      for (const [filePath, content] of allExpoContents) {
        if (!expoAppPaths.has(filePath)) continue;
        for (const pattern of EXPO_NAV_PATTERNS) {
          pattern.lastIndex = 0;
          let match;
          while ((match = pattern.exec(content)) !== null) {
            const url = match[2] ?? match[1];
            if (url && url.startsWith('/')) {
              allFetchCalls.push({ filePath, fetchURL: url, lineNumber: 0 });
            }
          }
        }
      }
    }

    // ── Cross-file fetch wrapper consumer extraction ──
    // When the parse phase discovered functions that internally call fetch(),
    // scan JS/TS consumer files for calls to those wrapper functions with
    // URL-like string arguments and add them to allFetchCalls so
    // processNextjsFetchRoutes can create FETCHES edges.
    // Wrapper names come from two sources: functions the parse phase
    // auto-detected as calling the bare global `fetch()`, plus any names the
    // user declared in `.gitnexusrc` `fetchWrappers` (#1589/#1852 residual).
    // Config names let an axios/custom-client wrapper — or one named outside the
    // built-in convention — still produce route_map consumers; without them it
    // silently falls back to `consumers: []`. Configured names alone are enough
    // to run the scan even when nothing was auto-detected.
    // Configured names are already validated/trimmed/de-duped/capped by
    // analyze-config.ts — trusted as-is (#1589/#1852 review F9, dropped the
    // redundant re-trim/re-filter). The single filter below guards only the
    // auto-detected `functionName`s, which have no shape guarantee.
    const configuredWrappers = ctx.options?.fetchWrappers ?? [];
    const wrapperNames = new Set<string>(
      [...(allFetchWrapperDefs ?? []).map((d) => d.functionName), ...configuredWrappers].filter(
        (n): n is string => typeof n === 'string' && n.trim().length > 0,
      ),
    );
    if (wrapperNames.size > 0 && routeRegistry.size > 0) {
      const jsFiles = allPaths.filter((p) => /\.[jt]sx?$/.test(p));
      if (jsFiles.length > 0) {
        // Reuse contents already read for handler extraction; only read the
        // remainder (mirrors the Expo block above). Avoids a second full read of
        // files we already have in memory.
        const unreadJsFiles = jsFiles.filter((p) => !handlerContents?.has(p));
        const extraContents =
          unreadJsFiles.length > 0
            ? await readFileContents(ctx.repoPath, unreadJsFiles)
            : new Map<string, string>();
        // One alternation regex over every wrapper name per file — O(files), not
        // O(files × wrappers) (#1852 review F3). Names are escaped and grouped
        // non-capturing so capture group 1 stays the URL. The left boundary is a
        // negative lookbehind, not `\b`: a bare configured name like `get` must
        // match the free call `get('/x')` but NOT a member access `client.get(`
        // (a `.get(` on an unrelated object), and `apiFetch` must not match
        // `myApiFetch`. Member-style wrappers are configured with the dot
        // (`client.get`), where the `.` is part of the pattern. The `u` flag +
        // Unicode property classes make the boundary cover non-ASCII identifier
        // characters too — ASCII `\w` would let `caféget('/x')` match `get`
        // (#1852 review F10).
        const alternation = [...wrapperNames].map(escapeRegex).join('|');
        const wrapperNameRegex = new RegExp(`(?<![.\\p{L}\\p{N}_$])(?:${alternation})`, 'gu');
        const skipBalancedTypeArgs = (content: string, openAngleIdx: number): number => {
          const limit = Math.min(content.length, openAngleIdx + 500);
          let angleDepth = 0;
          let parenDepth = 0;
          let braceDepth = 0;
          let bracketDepth = 0;
          let inString: string | null = null;
          for (let i = openAngleIdx; i < limit; i++) {
            const ch = content[i];
            if (inString) {
              if (ch === '\\') {
                i++;
                continue;
              }
              if (ch === inString) inString = null;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') {
              inString = ch;
              continue;
            }
            if (ch === '/' && content[i + 1] === '/') {
              while (i < limit && content[i] !== '\n') i++;
              continue;
            }
            if (ch === '/' && content[i + 1] === '*') {
              const end = content.indexOf('*/', i + 2);
              if (end === -1 || end >= limit) return -1;
              i = end + 1;
              continue;
            }
            if (ch === '{') braceDepth++;
            else if (ch === '}' && braceDepth > 0) braceDepth--;
            else if (ch === '(') parenDepth++;
            else if (ch === ')' && parenDepth > 0) parenDepth--;
            else if (ch === '[') bracketDepth++;
            else if (ch === ']' && bracketDepth > 0) bracketDepth--;
            else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
              if (ch === ';') return -1;
              if (ch === '<') angleDepth++;
              else if (ch === '>' && content[i - 1] !== '=') {
                angleDepth--;
                if (angleDepth === 0) return i;
              }
            }
          }
          return -1;
        };
        const scanContent = (filePath: string, content: string): void => {
          wrapperNameRegex.lastIndex = 0;
          // 1-based line number via a running newline counter: matches arrive in
          // ascending index, so accumulate newlines incrementally instead of
          // re-allocating `content.substring(0, match.index).split('\n')` on
          // every match (#1852 review F12). Output is identical.
          let line = 1;
          let scanned = 0;
          let match;
          while ((match = wrapperNameRegex.exec(content)) !== null) {
            let p = skipJsSpacesAndComments(content, match.index + match[0].length);
            if (content[p] === '<') {
              const closeAngle = skipBalancedTypeArgs(content, p);
              if (closeAngle === -1) continue;
              p = skipJsSpacesAndComments(content, closeAngle + 1);
            }
            if (content[p] !== '(') continue;
            const argStart = skipJsSpacesAndComments(content, p + 1);
            const urlMatch = /^(['"`])(\/[^'"`\s)]+)\1/.exec(content.slice(argStart));
            if (!urlMatch) continue;
            for (; scanned < match.index; scanned++) {
              if (content.charCodeAt(scanned) === 10 /* '\n' */) line++;
            }
            allFetchCalls.push({
              filePath,
              fetchURL: urlMatch[2],
              lineNumber: line,
            });
          }
        };
        for (const [filePath, content] of extraContents) scanContent(filePath, content);
        // Also scan already-read JS/TS handler files (a handler can itself
        // consume another route through a wrapper).
        if (handlerContents) {
          for (const p of jsFiles) {
            const cached = handlerContents.get(p);
            if (cached !== undefined) scanContent(p, cached);
          }
        }
      }
    }

    if (routeRegistry.size > 0 && allFetchCalls.length > 0) {
      // url → [route node keys at that url] (one per verb). A verb-less fetch()
      // consumer matches by URL and connects to every Route node at that URL.
      const routeUrlToKeys = new Map<string, string[]>();
      for (const [routeKey, entry] of routeRegistry) {
        const existing = routeUrlToKeys.get(entry.url);
        if (existing) existing.push(routeKey);
        else routeUrlToKeys.set(entry.url, [routeKey]);
      }

      const consumerPaths = [...new Set(allFetchCalls.map((c) => c.filePath))];
      const consumerContents = await readFileContents(ctx.repoPath, consumerPaths);

      processNextjsFetchRoutes(ctx.graph, allFetchCalls, routeUrlToKeys, consumerContents);
      if (isDev) {
        logger.info(
          `🔗 Processed ${allFetchCalls.length} fetch() calls against ${routeRegistry.size} routes`,
        );
      }
    }

    return { routeRegistry };
  },
};
