/**
 * Response shape extraction from route handler file content.
 * Detects .json() calls (JS/TS) and json_encode() calls (PHP),
 * extracts top-level keys, and classifies by HTTP status code.
 */

/** Return the status code (group 1) from the last match, or undefined. */
function lastMatchGroup(text: string, pattern: RegExp): number | undefined {
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) return undefined;
  return parseInt(matches[matches.length - 1][1], 10);
}

/** Build the {responseKeys, errorKeys} result, deduplicating and omitting empty. */
function buildShapeResult(
  successKeys: string[],
  errKeys: string[],
): { responseKeys?: string[]; errorKeys?: string[] } {
  return {
    ...(successKeys.length > 0 ? { responseKeys: [...new Set(successKeys)] } : {}),
    ...(errKeys.length > 0 ? { errorKeys: [...new Set(errKeys)] } : {}),
  };
}

export interface JsonResponseHelperSpec {
  readonly bodyArgIndex: number;
  readonly statusArgIndex?: number;
}

/**
 * Detect an HTTP status code associated with a .json() or helper call.
 */
export function detectStatusCode(
  content: string,
  jsonMatchPos: number,
  closingBracePos: number,
  statusArgIndex?: number,
): number | undefined {
  const lookbackStart = Math.max(0, jsonMatchPos - 200);
  const before = content.slice(lookbackStart, jsonMatchPos);
  const statusChainMatch = before.match(/\.status\s*\(\s*(\d{3})\s*\)\s*$/);
  if (statusChainMatch) {
    return parseInt(statusChainMatch[1], 10);
  }
  if (closingBracePos > 0) {
    const afterFirstArg = content.slice(closingBracePos + 1, closingBracePos + 150);
    const secondArgMatch = afterFirstArg.match(/^\s*,\s*\{[^}]*status\s*:\s*(\d{3})/);
    if (secondArgMatch) {
      return parseInt(secondArgMatch[1], 10);
    }
    if (statusArgIndex === 1) {
      const bareStatusMatch = afterFirstArg.match(/^\s*,\s*(\d{3})\b/);
      if (bareStatusMatch) {
        return parseInt(bareStatusMatch[1], 10);
      }
    }
  }
  const extendedBefore = content.slice(Math.max(0, jsonMatchPos - 300), jsonMatchPos);
  const callPrefix = content.slice(jsonMatchPos, Math.min(content.length, jsonMatchPos + 80));
  if (
    (/new\s+Response\s*\(\s*JSON\s*\.stringify\s*$/.test(extendedBefore) ||
      /^new\s+Response\s*\(\s*JSON\s*\.stringify\s*\(/.test(callPrefix)) &&
    closingBracePos > 0
  ) {
    const afterStringify = content.slice(closingBracePos + 1, closingBracePos + 200);
    const respStatusMatch = afterStringify.match(/^\s*\)\s*,\s*\{[^}]*status\s*:\s*(\d{3})/);
    if (respStatusMatch) {
      return parseInt(respStatusMatch[1], 10);
    }
  }
  return undefined;
}

/**
 * JS/TS keywords and literal value identifiers that must never be emitted as
 * object shorthand property keys (e.g. `ok: false`, `id: null`, `list: undefined`).
 */
const NON_KEY_SHORTHAND_IDENTIFIERS = new Set([
  'null',
  'true',
  'false',
  'undefined',
  'NaN',
  'Infinity',
  'this',
  'super',
  'await',
  'yield',
  'void',
  'typeof',
  'delete',
  'new',
  'in',
  'instanceof',
  'return',
  'throw',
  'break',
  'continue',
  'case',
  'default',
  'else',
  'if',
  'for',
  'while',
  'do',
  'switch',
  'try',
  'catch',
  'finally',
  'with',
  'debugger',
  'class',
  'const',
  'let',
  'var',
  'function',
  'import',
  'export',
  'extends',
  'implements',
  'interface',
  'package',
  'private',
  'protected',
  'public',
  'static',
  'enum',
]);

const REGEX_PREFIX_KEYWORDS = new Set([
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

/** Skip a JS/TS regex literal starting at `slashIdx` (`/`), returning its closing `/` index. */
function skipRegexLiteral(content: string, slashIdx: number): number {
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
    if (c === '/' && !inCharClass) {
      return k;
    }
  }
  return slashIdx;
}

/** Advance past whitespace and JS line/block comments, returning the next code index. */
function skipWhitespaceAndComments(content: string, idx: number): number {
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

/** Skip a JS/TS string or template literal starting at `quoteIdx`, returning its closing quote index. */
function skipStringOrTemplateLiteral(content: string, quoteIdx: number): number {
  const quote = content[quoteIdx];
  for (let i = quoteIdx + 1; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (quote === '`' && ch === '$' && content[i + 1] === '{') {
      const closeBrace = scanBalancedDelimiter(content, i + 1, '{');
      if (closeBrace === -1) return content.length - 1;
      i = closeBrace;
      continue;
    }
    if (ch === quote) return i;
  }
  return content.length - 1;
}

/**
 * Scan from an opening delimiter (`(`, `{`, or `[`) to its matching closing delimiter,
 * respecting strings, template `${...}` interpolations, comments, and regex literals.
 */
function scanBalancedDelimiter(content: string, openIdx: number, openCh: '(' | '{' | '['): number {
  const closeCh = openCh === '(' ? ')' : openCh === '{' ? '}' : ']';
  let depth = 0;
  let canStartRegex = true;

  for (let i = openIdx; i < content.length; i++) {
    const ch = content[i];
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
      i = skipRegexLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringOrTemplateLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === openCh) {
      depth++;
      canStartRegex = true;
      continue;
    }
    if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
      canStartRegex = false;
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[a-zA-Z0-9_$]/.test(content[end])) end++;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(content.slice(i, end));
      i = end - 1;
      continue;
    }
    if ('([,;:?=!&|~^+-*%<>{'.includes(ch)) {
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = false;
    }
  }
  return -1;
}

/**
 * Find opening `{` index(es) of the `targetArgIndex`-th argument in a call starting after `(`,
 * stopping before `)` or `,`. Handles direct object literals (`{ ... }`) and ternary branch
 * objects (`cond ? { ... } : { ... }`) without ever leaking into `ResponseInit` options in
 * subsequent arguments (e.g. `Response.json(payload, { headers })`).
 */
function findArgObjectStarts(content: string, startIdx: number, targetArgIndex = 0): number[] {
  let argIndex = 0;
  let i = skipWhitespaceAndComments(content, startIdx);

  while (i < content.length) {
    const ch = content[i];
    if (ch === ')') return [];
    if (argIndex === targetArgIndex) {
      if (ch === '{') return [i];
      const starts: number[] = [];
      let sawQuestion = false;
      while (i < content.length) {
        const c = content[i];
        if (c === ')' || c === ',') break;
        if (c === '"' || c === "'" || c === '`') {
          i = skipStringOrTemplateLiteral(content, i) + 1;
          continue;
        }
        if (c === '/' && content[i + 1] === '/') {
          while (i < content.length && content[i] !== '\n') i++;
          continue;
        }
        if (c === '/' && content[i + 1] === '*') {
          const end = content.indexOf('*/', i + 2);
          i = end === -1 ? content.length : end + 2;
          continue;
        }
        if (c === '?' || (sawQuestion && c === ':')) {
          if (c === '?') sawQuestion = true;
          const afterOp = skipWhitespaceAndComments(content, i + 1);
          if (content[afterOp] === '{') {
            starts.push(afterOp);
            const closeIdx = scanBalancedDelimiter(content, afterOp, '{');
            if (closeIdx === -1) break;
            i = closeIdx + 1;
            continue;
          }
          i = afterOp;
          continue;
        }
        if (c === '(' || c === '{' || c === '[') {
          const closeIdx = scanBalancedDelimiter(content, i, c);
          if (closeIdx === -1) break;
          i = closeIdx + 1;
          continue;
        }
        i++;
      }
      return starts;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringOrTemplateLiteral(content, i) + 1;
      continue;
    }
    if (ch === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2);
      i = end === -1 ? content.length : end + 2;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      const closeIdx = scanBalancedDelimiter(content, i, ch);
      if (closeIdx === -1) return [];
      i = closeIdx + 1;
      continue;
    }
    if (ch === ',') {
      argIndex++;
      i = skipWhitespaceAndComments(content, i + 1);
      continue;
    }
    i++;
  }
  return [];
}

/** Skip a property value or expression until the next top-level `,` or `}`. */
function skipToTopLevelCommaOrBrace(content: string, startIdx: number): number {
  let canStartRegex = true;
  for (let i = startIdx; i < content.length; i++) {
    const ch = content[i];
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
      i = skipRegexLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringOrTemplateLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      const closeIdx = scanBalancedDelimiter(content, i, ch);
      if (closeIdx === -1) return content.length;
      i = closeIdx;
      canStartRegex = false;
      continue;
    }
    if (ch === ',' || ch === '}') {
      return i;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[a-zA-Z0-9_$]/.test(content[end])) end++;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(content.slice(i, end));
      i = end - 1;
      continue;
    }
    if ('?:=!&|~^+-*%<>;'.includes(ch)) {
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = false;
    }
  }
  return content.length;
}

/**
 * Extract top-level keys contributed by object literals inside a spread expression
 * such as `...(cond ? { a, b: 1 } : {})` or `...(cond && { c: 2 })`, while ignoring
 * function calls like `...cameFor(touch)` or `...fn({ notAKey: 1 })`.
 */
function extractSpreadExpressionKeys(
  content: string,
  start: number,
  end: number,
  outKeys: string[],
): void {
  let lastToken: 'op' | 'ident' | 'close' | 'arrow' = 'op';

  for (let i = start; i < end; i++) {
    const ch = content[i];
    if (/\s/.test(ch)) continue;
    if (ch === '/' && content[i + 1] === '/') {
      while (i < end && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      const commentEnd = content.indexOf('*/', i + 2);
      i = commentEnd === -1 ? end - 1 : Math.min(end - 1, commentEnd + 1);
      continue;
    }
    if (ch === '/' && lastToken === 'op') {
      i = skipRegexLiteral(content, i);
      lastToken = 'close';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringOrTemplateLiteral(content, i);
      lastToken = 'close';
      continue;
    }
    if (ch === '(') {
      if (lastToken === 'ident' || lastToken === 'close') {
        const closeParen = scanBalancedDelimiter(content, i, '(');
        if (closeParen === -1) return;
        i = closeParen;
        lastToken = 'close';
      } else {
        lastToken = 'op';
      }
      continue;
    }
    if (ch === ')') {
      lastToken = 'close';
      continue;
    }
    if (ch === '[') {
      const closeBracket = scanBalancedDelimiter(content, i, '[');
      if (closeBracket === -1) return;
      i = closeBracket;
      lastToken = 'close';
      continue;
    }
    if (ch === '{') {
      if (lastToken === 'op') {
        const closingBrace = extractObjectLiteralKeys(content, i, outKeys);
        if (closingBrace === -1) return;
        i = closingBrace;
      } else {
        const closeBrace = scanBalancedDelimiter(content, i, '{');
        if (closeBrace === -1) return;
        i = closeBrace;
      }
      lastToken = 'close';
      continue;
    }
    if (ch === '=' && content[i + 1] === '>') {
      i++;
      lastToken = 'arrow';
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let identEnd = i + 1;
      while (identEnd < end && /[a-zA-Z0-9_$]/.test(content[identEnd])) identEnd++;
      const word = content.slice(i, identEnd);
      lastToken = REGEX_PREFIX_KEYWORDS.has(word) ? 'op' : 'ident';
      i = identEnd - 1;
      continue;
    }
    if ('?:=!&|~^+-*%<>,'.includes(ch)) {
      lastToken = 'op';
    } else {
      lastToken = 'close';
    }
  }
}

/**
 * Extract top-level property keys from a JS/TS object literal starting at `openBraceIdx`.
 * Returns the index of its matching `}`, or `-1` if unbalanced.
 */
function extractObjectLiteralKeys(
  content: string,
  openBraceIdx: number,
  outKeys: string[],
): number {
  let i = openBraceIdx + 1;
  while (i < content.length) {
    i = skipWhitespaceAndComments(content, i);
    if (i >= content.length) return -1;
    const ch = content[i];
    if (ch === '}') return i;
    if (ch === ',') {
      i++;
      continue;
    }
    if (content.startsWith('...', i)) {
      const spreadStart = i + 3;
      const spreadEnd = skipToTopLevelCommaOrBrace(content, spreadStart);
      extractSpreadExpressionKeys(content, spreadStart, spreadEnd, outKeys);
      i = spreadEnd;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const strEnd = skipStringOrTemplateLiteral(content, i);
      const p = skipWhitespaceAndComments(content, strEnd + 1);
      if (content[p] === ':') {
        const rawKey = content.slice(i + 1, strEnd);
        if (ch !== '`' || !rawKey.includes('${')) {
          outKeys.push(rawKey);
        }
        i = skipToTopLevelCommaOrBrace(content, p + 1);
      } else {
        i = skipToTopLevelCommaOrBrace(content, p);
      }
      continue;
    }
    if (ch === '[') {
      const closeBracket = scanBalancedDelimiter(content, i, '[');
      if (closeBracket === -1) return -1;
      i = skipToTopLevelCommaOrBrace(content, closeBracket + 1);
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let identEnd = i + 1;
      while (identEnd < content.length && /[a-zA-Z0-9_$]/.test(content[identEnd])) {
        identEnd++;
      }
      const key = content.slice(i, identEnd);
      const p = skipWhitespaceAndComments(content, identEnd);
      const nextCh = content[p];
      if (nextCh === ':') {
        outKeys.push(key);
        i = skipToTopLevelCommaOrBrace(content, p + 1);
      } else if (nextCh === ',' || nextCh === '}') {
        if (!NON_KEY_SHORTHAND_IDENTIFIERS.has(key)) {
          outKeys.push(key);
        }
        i = p;
      } else {
        i = skipToTopLevelCommaOrBrace(content, p);
      }
      continue;
    }
    i = skipToTopLevelCommaOrBrace(content, i + 1);
  }
  return -1;
}

function escapeShapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitTopLevelParams(paramsText: string): string[] {
  const params: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < paramsText.length; i++) {
    const ch = paramsText[i];
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if ((ch === ')' || ch === ']' || ch === '}' || ch === '>') && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      params.push(paramsText.slice(start, i));
      start = i + 1;
    }
  }
  params.push(paramsText.slice(start));
  return params
    .map((p) =>
      p
        .replace(/^\s*(?:\.\.\.)?/, '')
        .split(/[:=]/)[0]
        .trim(),
    )
    .filter((name) => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name));
}

/**
 * Find same-file thin JSON response wrapper helpers such as
 * `const jsonNoStore = (body, status = 200) => Response.json(body, { status, ... })`.
 */
export function extractJsonResponseHelpers(content: string): Map<string, JsonResponseHelperSpec> {
  const helpers = new Map<string, JsonResponseHelperSpec>();
  const helperPatterns = [
    /(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*\(([^)]*)\)\s*(?::[^=>\n]+)?=>\s*(?:\{\s*return\s+)?(?:[a-zA-Z_$][a-zA-Z0-9_$.]*\.)?json\s*\(([^)]*)\)/g,
    /function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(([^)]*)\)[^{]*\{\s*return\s+(?:[a-zA-Z_$][a-zA-Z0-9_$.]*\.)?json\s*\(([^)]*)\)/g,
  ];

  for (const pattern of helperPatterns) {
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(content)) !== null) {
      const fnName = m[1];
      const params = splitTopLevelParams(m[2]);
      const jsonArgs = m[3].trim();
      if (params.length === 0 || !jsonArgs) continue;
      const firstComma = jsonArgs.indexOf(',');
      const bodyArg = (firstComma === -1 ? jsonArgs : jsonArgs.slice(0, firstComma)).trim();
      const bodyArgIndex = params.indexOf(bodyArg);
      if (bodyArgIndex === -1) continue;

      let statusArgIndex: number | undefined;
      if (firstComma !== -1) {
        const restArgs = jsonArgs.slice(firstComma + 1);
        for (let idx = 0; idx < params.length; idx++) {
          if (idx === bodyArgIndex) continue;
          const param = params[idx];
          if (
            new RegExp(`\\bstatus\\s*(?::\\s*${escapeShapeRegex(param)}\\b|[,}])`).test(restArgs)
          ) {
            statusArgIndex = idx;
            break;
          }
        }
      }
      helpers.set(fnName, {
        bodyArgIndex,
        ...(statusArgIndex !== undefined ? { statusArgIndex } : {}),
      });
    }
  }
  return helpers;
}

/**
 * Extract response shapes from JS/TS handler file content.
 */
export function extractResponseShapes(
  content: string,
  jsonHelpers?: ReadonlyMap<string, JsonResponseHelperSpec>,
): {
  responseKeys?: string[];
  errorKeys?: string[];
} {
  const successKeys: string[] = [];
  const errKeys: string[] = [];
  const collectCalls = (
    pattern: RegExp,
    getSpec: (fnName: string | undefined) => JsonResponseHelperSpec,
  ) => {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const matchPos = match.index;
      const startIdx = matchPos + match[0].length;
      const spec = getSpec(match[1]);
      const objStarts = findArgObjectStarts(content, startIdx, spec.bodyArgIndex);
      for (const objStart of objStarts) {
        const callKeys: string[] = [];
        const closingBracePos = extractObjectLiteralKeys(content, objStart, callKeys);
        if (callKeys.length === 0) continue;
        const status = detectStatusCode(content, matchPos, closingBracePos, spec.statusArgIndex);
        if (status !== undefined && status >= 400) {
          errKeys.push(...callKeys);
        } else {
          successKeys.push(...callKeys);
        }
      }
    }
  };

  collectCalls(/\.json\s*\(/g, () => ({ bodyArgIndex: 0 }));
  collectCalls(/new\s+Response\s*\(\s*JSON\s*\.\s*stringify\s*\(/g, () => ({ bodyArgIndex: 0 }));

  if (jsonHelpers && jsonHelpers.size > 0) {
    const alternation = [...jsonHelpers.keys()].map(escapeShapeRegex).join('|');
    const helperPattern = new RegExp(`(?<![.\\p{L}\\p{N}_$])(${alternation})\\s*\\(`, 'gu');
    collectCalls(helperPattern, (name) => jsonHelpers.get(name!) ?? { bodyArgIndex: 0 });
  }

  return buildShapeResult(successKeys, errKeys);
}

/**
 * Find the last exit/die boundary in a string.
 * Matches: exit; exit(N); die; die('msg'); die($var);
 * Returns the index AFTER the boundary.
 */
function findLastExitBoundary(text: string): number {
  const pattern = /\b(exit|die)\s*(\([^)]*\))?\s*;/g;
  let lastEnd = -1;
  let m;
  while ((m = pattern.exec(text)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  return lastEnd;
}

function detectPHPStatusCode(content: string, jsonEncodePos: number): number | undefined {
  const lookbackStart = Math.max(0, jsonEncodePos - 300);
  let before = content.slice(lookbackStart, jsonEncodePos);
  const boundaryEnd = findLastExitBoundary(before);
  if (boundaryEnd !== -1) {
    before = before.slice(boundaryEnd);
  }
  return (
    lastMatchGroup(before, /http_response_code\s*\(\s*(\d{3})\s*\)/g) ??
    lastMatchGroup(before, /header\s*\(\s*['"]HTTP\/[\d.]+\s+(\d{3})/g) ??
    // CGI/FastCGI format
    lastMatchGroup(before, /header\s*\(\s*['"]Status:\s*(\d{3})/g)
  );
}

function findMatchingBracket(
  content: string,
  openPos: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  let inString: string | null = null;
  for (let j = openPos; j < content.length; j++) {
    const ch = content[j];
    if (inString) {
      if (ch === '\\') {
        j++;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === open) {
      depth++;
      continue;
    }
    if (ch === close) {
      depth--;
      if (depth === 0) return j;
      continue;
    }
  }
  return -1;
}

function extractPHPArrayKeys(arrayContent: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let inString: string | null = null;
  const topLevelRanges: Array<[number, number]> = [];
  let rangeStart = 0;
  for (let i = 0; i < arrayContent.length; i++) {
    const ch = arrayContent[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      if (depth === 0) topLevelRanges.push([rangeStart, i]);
      depth++;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth--;
      if (depth === 0) rangeStart = i + 1;
    }
  }
  if (depth === 0) topLevelRanges.push([rangeStart, arrayContent.length]);
  for (const [start, end] of topLevelRanges) {
    const segment = arrayContent.slice(start, end);
    const localPattern = /(['"])([a-zA-Z_][a-zA-Z0-9_]*)\1\s*=>/g;
    let m;
    while ((m = localPattern.exec(segment)) !== null) {
      keys.push(m[2]);
    }
  }
  return keys;
}

export function extractPHPResponseShapes(content: string): {
  responseKeys?: string[];
  errorKeys?: string[];
} {
  const successKeys: string[] = [];
  const errKeys: string[] = [];
  const jsonEncodePattern = /json_encode\s*\(/g;
  let match;
  while ((match = jsonEncodePattern.exec(content)) !== null) {
    const matchPos = match.index;
    const startIdx = matchPos + match[0].length;
    let i = startIdx;
    while (i < content.length && /\s/.test(content[i])) i++;
    if (i >= content.length) continue;
    let arrayEnd = -1;
    const openChar = content[i];
    if (openChar === '[') {
      arrayEnd = findMatchingBracket(content, i, '[', ']');
    } else if (content.slice(i, i + 6) === 'array(') {
      i += 5;
      arrayEnd = findMatchingBracket(content, i, '(', ')');
    } else {
      continue;
    }
    if (arrayEnd === -1) continue;
    const arrayContent = content.slice(i + 1, arrayEnd);
    const callKeys = extractPHPArrayKeys(arrayContent);
    if (callKeys.length === 0) continue;
    const status = detectPHPStatusCode(content, matchPos);
    if (status !== undefined && status >= 400) {
      errKeys.push(...callKeys);
    } else {
      successKeys.push(...callKeys);
    }
  }
  return buildShapeResult(successKeys, errKeys);
}
