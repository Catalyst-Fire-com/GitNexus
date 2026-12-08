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

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GraphNode, Range } from 'gitnexus-shared';
import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { ParseOutput } from './parse.js';
import type { ExtractedFetchCall } from '../workers/parse-worker.js';
import { isTemplateRouteCandidate } from '../utils/template-file.js';
import { nextjsFileToRouteURL, normalizeFetchURL } from '../route-extractors/nextjs.js';
import { buildFetchWrapperIndex } from '../route-extractors/fetch-wrapper-index.js';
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
import {
  matchFetchRouteKeys,
  requestRouteKeys,
  processNextjsFetchRoutes,
  type MountedFetchRoutes,
  type MountedRouteCollision,
} from '../call-processor.js';
import {
  DISPATCH_GUARD_SOURCE,
  reconcileDispatchGuardRoutes,
} from '../route-extractors/dispatch-guard.js';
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
export { isTemplateRouteCandidate } from '../utils/template-file.js';

const NON_DELEGATE_CALLEES = new Set([
  'Response',
  'fetch',
  'Promise',
  'Error',
  'TypeError',
  'RangeError',
  'URL',
  'URLSearchParams',
  'Headers',
  'Request',
  'JSON',
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Date',
  'Math',
  'RegExp',
  'Set',
  'Map',
  'console',
]);

/** Union responseKeys and errorKeys from two shape extracts without dropping partial coverage. */
export function mergeResponseShapes(
  a: { responseKeys?: string[]; errorKeys?: string[] },
  b: { responseKeys?: string[]; errorKeys?: string[] },
): { responseKeys?: string[]; errorKeys?: string[] } {
  const responseKeys = [...new Set([...(a.responseKeys ?? []), ...(b.responseKeys ?? [])])];
  const errorKeys = [...new Set([...(a.errorKeys ?? []), ...(b.errorKeys ?? [])])];
  return {
    ...(responseKeys.length > 0 ? { responseKeys } : {}),
    ...(errorKeys.length > 0 ? { errorKeys } : {}),
  };
}

/** Extract direct `return [await] helper(...)` callee names from a route dispatcher branch. */
export function extractDelegatedCalleeNames(branchText: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const re = /\breturn\s+(?:await\s+)?([A-Za-z_$][\w$]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(branchText)) !== null) {
    const name = match[1];
    if (NON_DELEGATE_CALLEES.has(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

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
  /**
   * File containing the recorded handler range. An inherited NestJS handler
   * may live in a different file from the controller that mounts the route.
   * The route, its file edge and its middleware stay with the controller.
   */
  handlerFilePath?: string;
  /** Range of that handler's declaration in `handlerFilePath`. */
  handlerRange?: Range;
  /**
   * The URL the route had before a mount declared in another file moved it
   * (`ExtractedDecoratorRoute.unmountedPrefix`). Only requests with evidence
   * of an omitted base can match this alias.
   */
  unmountedUrl?: string;
}

export interface RoutesOutput {
  routeRegistry: Map<string, RouteEntry>;
}

export interface TemplateFetchCall {
  filePath: string;
  fetchURL: string;
  lineNumber: number;
}

/** Preserve the caller's base only when the wrapper forwards that URL before any suffix. */
function forwardedRequest(
  call: ExtractedFetchCall,
  fetchURL: string,
  httpMethod?: string,
): ExtractedFetchCall {
  if (!fetchURL.startsWith(call.fetchURL))
    return { ...call, fetchURL, httpMethod, hasOmittedBase: undefined, mountedFetchURL: undefined };
  let mountedFetchURL = call.mountedFetchURL;
  if (mountedFetchURL != null) mountedFetchURL += fetchURL.slice(call.fetchURL.length);
  return { ...call, fetchURL, httpMethod, mountedFetchURL };
}

function mountedFetchRoutes(
  routeRegistry: ReadonlyMap<string, RouteEntry>,
  routeUrlToKeys: Map<string, string[]>,
  preSeeded: ReadonlySet<string>,
  collisions?: ReadonlyMap<string, MountedRouteCollision>,
): MountedFetchRoutes | undefined {
  // A client often holds the mount in its base URL: `${API_URL}/venues` with
  // `API_URL` ending in `/api` reaches the route served at `/api/venues`, and
  // only `/venues` is left once the unknown base is stripped. Such a consumer
  // matches the URL the route had before the mount. A route really served at
  // that URL keeps it: the alias never competes with a served route.
  const mountedMethods = new Map<string, string | undefined>();
  let urlsIncludingMountAliases = routeUrlToKeys;
  for (const [routeKey, entry] of routeRegistry) {
    const alias = entry.unmountedUrl ?? collisions?.get(routeKey)?.alias;
    if (alias === undefined || preSeeded.has(routeKey)) continue;
    mountedMethods.set(routeKey, entry.method);
    if (routeUrlToKeys.has(alias)) continue;
    if (urlsIncludingMountAliases === routeUrlToKeys)
      urlsIncludingMountAliases = new Map(routeUrlToKeys);
    const sharing = urlsIncludingMountAliases.get(alias);
    if (sharing) sharing.push(routeKey);
    else urlsIncludingMountAliases.set(alias, [routeKey]);
  }
  return mountedMethods.size
    ? {
        urls: urlsIncludingMountAliases,
        methods: mountedMethods,
        ordinary: new Set(collisions?.keys()),
      }
    : undefined;
}

function linkRouteOwner(
  graph: PipelineContext['graph'],
  routeNodeId: string,
  filePath: string,
  symbolId: string | undefined,
  reason: string,
): void {
  const owners = [generateId('File', filePath)];
  if (symbolId) owners.push(symbolId);
  for (const sourceId of owners)
    graph.addRelationship({
      id: generateId('HANDLES_ROUTE', `${sourceId}->${routeNodeId}`),
      sourceId,
      targetId: routeNodeId,
      type: 'HANDLES_ROUTE',
      confidence: 1,
      reason,
    });
}

/** A mount may also be served by a separate application at the same method and path. */
function linkOtherMountOwners(
  graph: PipelineContext['graph'],
  collisions: ParseOutput['mountedRouteCollisions'],
  selected: ParseOutput['selectedRoutes'],
  preSeeded: ReadonlySet<string>,
): void {
  for (const [key, collision] of collisions ?? []) {
    const routeNodeId = generateId('Route', key);
    if (preSeeded.has(key) || !graph.getNode(routeNodeId)) continue;
    const owner = selected.has(collision.ordinary.route) ? collision.mounted : collision.ordinary;
    const { route, symbolId } = owner;
    const node = symbolId ? graph.getNode(symbolId) : undefined;
    const reason =
      'decoratorName' in route
        ? (route.source ?? `decorator-${route.decoratorName}`)
        : 'framework-route';
    const dataFile = reason === DATA_ROUTE_TABLE_SOURCE ? node?.properties.filePath : undefined;
    const file = typeof dataFile === 'string' ? dataFile : route.filePath;
    linkRouteOwner(graph, routeNodeId, file, node?.id, reason);
  }
}

/** Route node key → files whose calls pass a URL that links to that route. */
function filesByRouteKey(
  calls: readonly ExtractedFetchCall[],
  routeUrlToKeys: Map<string, string[]>,
  mounts?: MountedFetchRoutes,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  // Cache identical request evidence across call sites.
  const routeKeysByUrl = new Map<string, string[] | undefined>();
  for (const call of calls) {
    const key = mounts
      ? JSON.stringify({
          url: call.fetchURL,
          alias: call.hasOmittedBase,
          actual: call.mountedFetchURL,
          method: call.httpMethod,
        })
      : call.fetchURL;
    if (!routeKeysByUrl.has(key)) {
      const normalized = normalizeFetchURL(call.fetchURL);
      routeKeysByUrl.set(
        key,
        normalized ? requestRouteKeys(call, normalized, routeUrlToKeys, mounts) : undefined,
      );
    }
    for (const routeKey of routeKeysByUrl.get(key) ?? []) {
      const files = out.get(routeKey) ?? new Set<string>();
      files.add(call.filePath);
      out.set(routeKey, files);
    }
  }
  return out;
}

/**
 * A file that passes a route's URL to a function not proven to send requests
 * may still consume it, so `api_impact` reports its consumer count as a lower
 * bound (#3488). Proven consumers and the route's own file are not counted.
 */
function markUnverifiedConsumers(
  graph: PipelineContext['graph'],
  routeUrlToKeys: Map<string, string[]>,
  provenCalls: readonly ExtractedFetchCall[],
  unprovenCalls: readonly ExtractedFetchCall[],
  mounts?: MountedFetchRoutes,
): void {
  const unproven = filesByRouteKey(unprovenCalls, routeUrlToKeys, mounts);
  if (unproven.size === 0) return;
  const proven = filesByRouteKey(provenCalls, routeUrlToKeys, mounts);
  for (const [routeKey, files] of unproven) {
    const route = graph.getNode(generateId('Route', routeKey));
    if (!route) continue;
    let count = 0;
    for (const file of files) {
      if (file !== route.properties.filePath && !proven.get(routeKey)?.has(file)) count++;
    }
    if (count > 0) route.properties.unverifiedConsumers = count;
  }
}

/** Per-phase memoization for immutable source inputs. Undefined is a cached result too. */
function readOnce<T>(cache: Map<string, T>, key: string, read: () => T): T {
  if (cache.has(key)) return cache.get(key) as T;
  const value = read();
  cache.set(key, value);
  return value;
}

function handlerSymbolContent(
  sourceLines: readonly string[] | undefined,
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
  return sourceLines?.slice(startLine, endLine + 1).join('\n');
}

/** The text a source range covers: 1-based lines, 0-based columns in UTF-16 units. */
function rangeContent(
  sourceLines: readonly string[] | undefined,
  range: Range,
): string | undefined {
  if (sourceLines === undefined) return undefined;
  const lines = sourceLines.slice(range.startLine - 1, range.endLine);
  if (lines.length === 0) return undefined;
  // The end first: on a single line both cuts apply to the same string.
  const last = lines.length - 1;
  lines[last] = lines[last].slice(0, range.endCol);
  lines[0] = lines[0].slice(range.startCol);
  return lines.join('\n');
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
      allFetchWrapperCalls,
      allExtractedRoutes,
      allDecoratorRoutes,
      routeHandlerSymbols,
      selectedRoutes,
      mountedRouteCollisions,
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
      if (!selectedRoutes || selectedRoutes.has(route)) {
        addRoute(
          routeUrl,
          {
            filePath: route.filePath,
            source: 'framework-route',
            method: normalizeRouteMethod(route.httpMethod),
          },
          route.lineNumber,
        );
      }
      // Losing declarations may still provide distinct named aliases.
      if (route.routeName && !namedRouteRegistry.has(route.routeName)) {
        namedRouteRegistry.set(route.routeName, routeUrl);
      }
    }
    // A dispatch-guard route observed WITHOUT a verb is dropped when the same
    // URL is claimed WITH one anywhere in the repo — the split route-table
    // idiom, which no single file can reconcile. Framework routes are untouched;
    // their verb-less form is a declaration, not a weaker observation.
    const prefixRouteKeys = new Set<string>();
    for (const dr of reconcileDispatchGuardRoutes(allDecoratorRoutes)) {
      if (isTestFilePath(dr.filePath)) continue;
      if (selectedRoutes && !selectedRoutes.has(dr)) continue;
      const url = normalizeExtractedRoutePath(dr.routePath, dr.prefix ?? null);
      const method = normalizeRouteMethod(dr.httpMethod);
      const routeKey = routeNodeKey(method, url);
      if (
        dr.source === DISPATCH_GUARD_SOURCE &&
        dr.routePath.endsWith('/') &&
        dr.routePath.length > 1
      ) {
        prefixRouteKeys.add(routeKey);
      }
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
          ...(dr.handlerRange === undefined
            ? {}
            : {
                handlerFilePath: dr.handlerFilePath ?? dr.filePath,
                handlerRange: dr.handlerRange,
              }),
          ...(dr.unmountedPrefix === undefined
            ? {}
            : { unmountedUrl: normalizeExtractedRoutePath(dr.routePath, dr.unmountedPrefix) }),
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
      const handlerPaths = new Set<string>();
      const symbolRouteCounts = new Map<string, number>();
      const unsymbolizedFileCounts = new Map<string, number>();
      for (const { handlerSymbol, handlerPath, entry } of routes) {
        handlerPaths.add(handlerPath);
        if (entry.handlerFilePath !== undefined) handlerPaths.add(entry.handlerFilePath);
        const symPath = handlerSymbol?.node.properties.filePath;
        if (typeof symPath === 'string') handlerPaths.add(symPath);
        if (handlerSymbol && symPath === handlerPath) {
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
      handlerContents = await readFileContents(ctx.repoPath, [...handlerPaths]);

      const importedByFile = new Map<string, Set<string>>();
      for (const rel of ctx.graph.iterRelationshipsByType('IMPORTS')) {
        const fromPath = ctx.graph.getNode(rel.sourceId)?.properties.filePath;
        const toPath = ctx.graph.getNode(rel.targetId)?.properties.filePath;
        if (typeof fromPath === 'string' && typeof toPath === 'string') {
          let targets = importedByFile.get(fromPath);
          if (!targets) {
            targets = new Set<string>();
            importedByFile.set(fromPath, targets);
          }
          targets.add(toPath);
        }
      }

      const functionsByName = new Map<string, GraphNode[]>();
      for (const node of ctx.graph.iterNodes()) {
        if (node.label !== 'Function') continue;
        const fnName = node.properties.name;
        if (typeof fnName !== 'string') continue;
        let list = functionsByName.get(fnName);
        if (!list) {
          list = [];
          functionsByName.set(fnName, list);
        }
        list.push(node);
      }

      const ensureContent = (filePath: string): string | undefined => {
        if (handlerContents?.has(filePath)) return handlerContents.get(filePath);
        try {
          const loaded = readFileSync(path.join(ctx.repoPath, filePath), 'utf8');
          handlerContents?.set(filePath, loaded);
          return loaded;
        } catch {
          return undefined;
        }
      };

      const findDelegatedHandler = (
        branchText: string,
        fromFile: string,
      ): GraphNode | undefined => {
        const imported = importedByFile.get(fromFile);
        for (const name of extractDelegatedCalleeNames(branchText)) {
          const candidates = (functionsByName.get(name) ?? []).filter((n) => {
            const p = n.properties.filePath;
            return p === fromFile || imported?.has(p as string);
          });
          if (candidates.length === 1) return candidates[0];
          const importedMatch = candidates.find((n) =>
            imported?.has(n.properties.filePath as string),
          );
          if (importedMatch) return importedMatch;
        }
        return undefined;
      };

      const linesByPath = new Map<string, string[] | undefined>();
      const linesFor = (filePath: string) =>
        readOnce(linesByPath, filePath, () => handlerContents?.get(filePath)?.split(/\r?\n/));
      const jsonHelpersByFile = new Map<string, ReadonlyMap<string, JsonResponseHelperSpec>>();
      const helpersFor = (filePath: string) => {
        if (filePath.endsWith('.php')) return undefined;
        return readOnce(jsonHelpersByFile, filePath, () => {
          const text = handlerContents?.get(filePath);
          return text ? extractJsonResponseHelpers(text) : new Map();
        });
      };
      const shapes = new Map<string, ReturnType<typeof extractResponseShapes>>();
      const phpShapes = new Map<string, ReturnType<typeof extractResponseShapes>>();
      const middlewareChains = new Map<string, string[] | undefined>();

      for (const { routeKey, entry, handlerSymbol, handlerPath } of routes) {
        const { source: routeSource, method: routeMethod, url } = entry;
        const content = handlerContents.get(handlerPath);
        const handlerSymbolId = handlerSymbol?.id;
        const dataRoute = entry.source === DATA_ROUTE_TABLE_SOURCE;
        const symbolContent = () =>
          handlerSymbolContent(linesFor(handlerPath), handlerSymbol?.node);
        const analysisContent = () => (dataRoute && content ? symbolContent() : content);
        const analysisKey = JSON.stringify([
          handlerPath,
          dataRoute,
          dataRoute ? handlerSymbolId : null,
        ]);
        // A table entry's middleware is function-scoped. Other routes use their own
        // file's middleware even when they inherit the handler from another file.
        const middleware = readOnce(middlewareChains, analysisKey, () => {
          const text = analysisContent();
          return text ? extractMiddlewareChain(text)?.chain : undefined;
        });

        const sameFileHandler =
          handlerSymbol && handlerSymbol.node.properties.filePath === handlerPath
            ? handlerSymbol
            : undefined;
        const sharesScope = sameFileHandler
          ? (symbolRouteCounts.get(sameFileHandler.id) ?? 0) > 1
          : (unsymbolizedFileCounts.get(handlerPath) ?? 0) > 1;
        const base = entry.handlerFilePath;
        const span = entry.handlerRange;
        // Reuse a response shape only for the same source selection and parser.
        // A shared base method can be mounted under many controller prefixes, and
        // a multi-route handler like Worker fetch() needs per-route branch scoping.
        const shapeKey =
          base !== undefined && span !== undefined
            ? JSON.stringify([base, span.startLine, span.startCol, span.endLine, span.endCol])
            : sharesScope && !dataRoute
              ? JSON.stringify([analysisKey, 'branch', routeKey])
              : JSON.stringify([analysisKey, sameFileHandler ? handlerSymbolId : null]);
        const shapesFor = (
          cache: typeof shapes,
          extract: (text: string) => ReturnType<typeof extractResponseShapes>,
        ) =>
          readOnce(cache, shapeKey, () => {
            let text: string | undefined;
            if (base !== undefined && span !== undefined) {
              text = rangeContent(linesFor(base), span);
            } else {
              let contentStartLine = 1;
              if (content && sameFileHandler) {
                const sliced = symbolContent();
                if (sliced !== undefined) {
                  text = sliced;
                  const startLine = sameFileHandler.node.properties.startLine;
                  if (typeof startLine === 'number') contentStartLine = startLine + 1;
                }
              }
              if (text === undefined) text = analysisContent();
              if (text && sharesScope && !dataRoute) {
                const routeLine = routeLineNumbers.get(routeKey);
                const relLine =
                  routeLine !== undefined ? routeLine - contentStartLine + 1 : undefined;
                const branchContent = extractRouteBranchContent(text, url, routeMethod, relLine);
                if (branchContent !== undefined) text = branchContent;
              }
            }
            let merged = text ? extract(text) : {};

            if (!handlerPath.endsWith('.php')) {
              if (handlerSymbol && handlerSymbol.id !== sameFileHandler?.id) {
                const symFile = handlerSymbol.node.properties.filePath;
                if (typeof symFile === 'string') {
                  ensureContent(symFile);
                  const symText = handlerSymbolContent(linesFor(symFile), handlerSymbol.node);
                  if (symText) {
                    merged = mergeResponseShapes(
                      merged,
                      extractResponseShapes(symText, helpersFor(symFile)),
                    );
                  }
                }
              } else if (sharesScope && !dataRoute && text && !merged.responseKeys?.length) {
                const target = findDelegatedHandler(text, handlerPath);
                const targetFile = target?.properties.filePath;
                if (target && typeof targetFile === 'string') {
                  ensureContent(targetFile);
                  const delegateText = handlerSymbolContent(linesFor(targetFile), target);
                  if (delegateText) {
                    merged = mergeResponseShapes(
                      merged,
                      extractResponseShapes(delegateText, helpersFor(targetFile)),
                    );
                  }
                }
              }
            }
            return merged;
          });
        const { responseKeys, errorKeys } = handlerPath.endsWith('.php')
          ? shapesFor(phpShapes, extractPHPResponseShapes)
          : shapesFor(shapes, (text) =>
              extractResponseShapes(text, helpersFor(base ?? handlerPath)),
            );

        const routeNodeId = generateId('Route', routeKey);
        ctx.graph.addNode({
          id: routeNodeId,
          label: 'Route',
          properties: {
            name: url,
            filePath: handlerPath,
            ...(routeMethod ? { method: routeMethod } : {}),
            ...(handlerSymbolId ? { handlerSymbolId } : {}),
            ...(responseKeys ? { responseKeys: [...responseKeys] } : {}),
            ...(errorKeys ? { errorKeys: [...errorKeys] } : {}),
            ...(middleware && middleware.length > 0 ? { middleware: [...middleware] } : {}),
          },
        });

        linkRouteOwner(ctx.graph, routeNodeId, handlerPath, handlerSymbolId, routeSource);
      }
      linkOtherMountOwners(ctx.graph, mountedRouteCollisions, selectedRoutes, preSeededKeys);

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
              // 0-based like the AST sites, so the navigation call is attributed
              // to the component that contains it rather than to whatever spans
              // line 0.
              const lineNumber = content.slice(0, match.index).split('\n').length - 1;
              allFetchCalls.push({ filePath, fetchURL: url, lineNumber });
            }
          }
        }
      }
    }

    // Match AST candidates only after all wrapper definitions are known. The
    // provider captures each call's complete callee and first argument during
    // parsing; no source reread, reparse, or type-argument scanning is needed.
    // Configured names also cover wrappers built on axios/custom clients.
    const configuredWrappers = (ctx.options?.fetchWrappers ?? []).filter(
      (n): n is string => typeof n === 'string' && n.trim().length > 0,
    );
    // The index is only worth building when a candidate call can match a route.
    const wrapperCalls = allFetchWrapperCalls ?? [];
    const unprovenCalls: ExtractedFetchCall[] = [];
    if (routeRegistry.size > 0 && wrapperCalls.length > 0) {
      const wrappers = buildFetchWrapperIndex(allFetchWrapperDefs ?? [], configuredWrappers);
      for (const call of wrapperCalls) {
        const urls = wrappers.urlsForCall(call);
        if (urls.length === 0) {
          if (!wrappers.isWrapperCall(call)) unprovenCalls.push(call);
          continue;
        }
        const httpMethod = call.httpMethod ?? wrappers.methodForCall(call);
        for (const fetchURL of urls)
          allFetchCalls.push(forwardedRequest(call, fetchURL, httpMethod));
      }
    }

    // url → [route node keys at that url] (one per verb). A verb-less fetch()
    // consumer uses the ordinary URL-only behavior unless a route was relocated.
    const routeUrlToKeys = new Map<string, string[]>();
    for (const [routeKey, entry] of routeRegistry) {
      const existing = routeUrlToKeys.get(entry.url);
      if (existing) existing.push(routeKey);
      else routeUrlToKeys.set(entry.url, [routeKey]);
      if (prefixRouteKeys.has(routeKey) && !entry.url.endsWith('/')) {
        const prefixKey = `${entry.url}/`;
        const prefixExisting = routeUrlToKeys.get(prefixKey);
        if (prefixExisting) prefixExisting.push(routeKey);
        else routeUrlToKeys.set(prefixKey, [routeKey]);
      }
    }
    const mounts = mountedFetchRoutes(
      routeRegistry,
      routeUrlToKeys,
      preSeededKeys,
      mountedRouteCollisions,
    );
    if (unprovenCalls.length > 0) {
      markUnverifiedConsumers(ctx.graph, routeUrlToKeys, allFetchCalls, unprovenCalls, mounts);
    }

    if (routeRegistry.size > 0 && allFetchCalls.length > 0) {
      const consumerPaths = [...new Set(allFetchCalls.map((c) => c.filePath))];
      const consumerContents = await readFileContents(ctx.repoPath, consumerPaths);

      processNextjsFetchRoutes(ctx.graph, allFetchCalls, routeUrlToKeys, consumerContents, mounts);
      if (isDev) {
        logger.info(
          `🔗 Processed ${allFetchCalls.length} fetch() calls against ${routeRegistry.size} routes`,
        );
      }
    }

    return { routeRegistry };
  },
};
