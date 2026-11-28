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

/**
 * Detect an HTTP status code associated with a .json() call.
 */
export function detectStatusCode(
  content: string,
  jsonMatchPos: number,
  closingBracePos: number,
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
  }
  const extendedBefore = content.slice(Math.max(0, jsonMatchPos - 300), jsonMatchPos);
  if (/new\s+Response\s*\(\s*JSON\s*\.stringify\s*$/.test(extendedBefore) && closingBracePos > 0) {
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

/**
 * Find the opening `{` of the first argument in a `.json(...)` call, stopping
 * before `)` or a top-level `,` (so `Response.json(body, { headers })` does not
 * scan the `ResponseInit` options object as response body keys).
 */
function findFirstArgObjectStart(content: string, startIdx: number): number {
  let parenDepth = 0;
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
      if (ch === inString) inString = null;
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
      i = skipRegexLiteral(content, i);
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      canStartRegex = false;
      continue;
    }
    if (ch === '{' && parenDepth === 0 && bracketDepth === 0) {
      return i;
    }
    if (ch === '(') {
      parenDepth++;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return -1;
      parenDepth--;
      canStartRegex = false;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      canStartRegex = true;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      canStartRegex = false;
      continue;
    }
    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      return -1;
    }
    if ('?:=!&|~^+-*%<>;'.includes(ch)) {
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = false;
    }
  }
  return -1;
}

/**
 * Extract response shapes from JS/TS handler file content.
 */
export function extractResponseShapes(content: string): {
  responseKeys?: string[];
  errorKeys?: string[];
} {
  const successKeys: string[] = [];
  const errKeys: string[] = [];
  const jsonPattern = /\.json\s*\(/g;
  let jsonMatch;
  while ((jsonMatch = jsonPattern.exec(content)) !== null) {
    const matchPos = jsonMatch.index;
    const startIdx = matchPos + jsonMatch[0].length;
    const i = findFirstArgObjectStart(content, startIdx);
    if (i === -1) continue;
    const callKeys: string[] = [];
    let depth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let expectingKey = true;
    let canStartRegex = true;
    let inString: string | null = null;
    let closingBracePos = -1;
    for (let j = i; j < content.length; j++) {
      const ch = content[j];
      if (inString) {
        if (ch === '\\') {
          j++;
          continue;
        }
        if (ch === inString) inString = null;
        continue;
      }
      if (ch === '/' && content[j + 1] === '/') {
        while (j < content.length && content[j] !== '\n') j++;
        continue;
      }
      if (ch === '/' && content[j + 1] === '*') {
        const end = content.indexOf('*/', j + 2);
        j = end === -1 ? content.length - 1 : end + 1;
        continue;
      }
      if (ch === '/' && canStartRegex) {
        j = skipRegexLiteral(content, j);
        canStartRegex = false;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        // Quoted string at top-level key position before ':' is a property key (e.g., { 'courses': data })
        if (depth === 1 && parenDepth === 0 && bracketDepth === 0 && expectingKey) {
          const quote = ch;
          const strStart = j + 1;
          let strEnd = -1;
          for (let s = strStart; s < content.length; s++) {
            if (content[s] === '\\') {
              s++;
              continue;
            }
            if (content[s] === quote) {
              strEnd = s;
              break;
            }
          }
          if (strEnd !== -1) {
            const p = skipWhitespaceAndComments(content, strEnd + 1);
            if (content[p] === ':') {
              callKeys.push(content.slice(strStart, strEnd));
              expectingKey = false;
              canStartRegex = true;
              j = p;
              continue;
            }
            expectingKey = false;
            canStartRegex = false;
            j = strEnd;
            continue;
          }
        }
        inString = ch;
        canStartRegex = false;
        continue;
      }
      if (ch === '{') {
        depth++;
        if (depth === 1) expectingKey = true;
        canStartRegex = true;
        continue;
      }
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          closingBracePos = j;
          break;
        }
        canStartRegex = false;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        canStartRegex = true;
        continue;
      }
      if (ch === ')') {
        if (parenDepth > 0) parenDepth--;
        canStartRegex = false;
        continue;
      }
      if (ch === '[') {
        bracketDepth++;
        if (depth === 1 && parenDepth === 0 && bracketDepth === 1) {
          expectingKey = false;
        }
        canStartRegex = true;
        continue;
      }
      if (ch === ']') {
        if (bracketDepth > 0) bracketDepth--;
        canStartRegex = false;
        continue;
      }
      if (depth !== 1 || parenDepth !== 0 || bracketDepth !== 0) {
        if (/[a-zA-Z_$]/.test(ch)) {
          let end = j + 1;
          while (end < content.length && /[a-zA-Z0-9_$]/.test(content[end])) end++;
          canStartRegex = REGEX_PREFIX_KEYWORDS.has(content.slice(j, end));
          j = end - 1;
        } else if (',;:?=!&|~^+-*%<>'.includes(ch)) {
          canStartRegex = true;
        } else if (!/\s/.test(ch)) {
          canStartRegex = false;
        }
        continue;
      }
      if (ch === ',') {
        expectingKey = true;
        canStartRegex = true;
        continue;
      }
      if (ch === ':') {
        expectingKey = false;
        canStartRegex = true;
        continue;
      }
      if (expectingKey && /[a-zA-Z_$]/.test(ch)) {
        let identEnd = j + 1;
        while (identEnd < content.length && /[a-zA-Z0-9_$]/.test(content[identEnd])) {
          identEnd++;
        }
        const key = content.slice(j, identEnd);
        const p = skipWhitespaceAndComments(content, identEnd);
        const nextCh = content[p];
        if (nextCh === ':') {
          callKeys.push(key);
          expectingKey = false;
          canStartRegex = true;
          j = p;
        } else if (nextCh === ',' || nextCh === '}') {
          if (!NON_KEY_SHORTHAND_IDENTIFIERS.has(key)) {
            callKeys.push(key);
          }
          expectingKey = false;
          canStartRegex = false;
          j = identEnd - 1;
        } else {
          expectingKey = false;
          canStartRegex = REGEX_PREFIX_KEYWORDS.has(key);
          j = identEnd - 1;
        }
        continue;
      }
      if (/[a-zA-Z_$]/.test(ch)) {
        let identEnd = j + 1;
        while (identEnd < content.length && /[a-zA-Z0-9_$]/.test(content[identEnd])) {
          identEnd++;
        }
        canStartRegex = REGEX_PREFIX_KEYWORDS.has(content.slice(j, identEnd));
        j = identEnd - 1;
        continue;
      }
      if (!/\s/.test(ch)) {
        if (expectingKey) expectingKey = false;
        canStartRegex = '?:=!&|~^+-*%<>.'.includes(ch);
      }
    }
    if (callKeys.length === 0) continue;
    const status = detectStatusCode(content, matchPos, closingBracePos);
    if (status !== undefined && status >= 400) {
      errKeys.push(...callKeys);
    } else {
      successKeys.push(...callKeys);
    }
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
