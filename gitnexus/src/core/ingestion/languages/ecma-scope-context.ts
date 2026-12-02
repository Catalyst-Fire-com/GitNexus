import { getLanguageFromFilename, SupportedLanguages, type ParsedFile } from 'gitnexus-shared';
import type { ScopeResolver } from '../scope-resolution/contract/scope-resolver.js';
import { extractParsedFile } from '../scope-extractor-bridge.js';

/**
 * Expand JS or TS scope-resolution context across `.js` <-> `.ts` module imports
 * without parsing foreign-language targets with the caller's own grammar.
 */
export function collectEcmaScopeContextPaths(options: {
  ownLanguage: SupportedLanguages;
  resolveImportTarget: ScopeResolver['resolveImportTarget'];
  languageProvider: ScopeResolver['languageProvider'];
  primaryFilePaths: readonly string[];
  preExtractedByPath: ReadonlyMap<string, ParsedFile>;
  entryFileContents: ReadonlyMap<string, string>;
  allScannedPaths: ReadonlySet<string>;
  resolutionConfig?: unknown;
}): Set<string> {
  const {
    ownLanguage,
    resolveImportTarget,
    languageProvider,
    primaryFilePaths,
    preExtractedByPath,
    entryFileContents,
    allScannedPaths,
    resolutionConfig,
  } = options;
  const visited = new Set<string>(primaryFilePaths);
  const queue = [...primaryFilePaths];
  const fallbackParsed = new Map<string, ParsedFile>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    let parsed = preExtractedByPath.get(current) ?? fallbackParsed.get(current);
    if (parsed === undefined && getLanguageFromFilename(current) === ownLanguage) {
      const source = entryFileContents.get(current);
      if (source !== undefined) {
        parsed = extractParsedFile(languageProvider, source, current);
        if (parsed !== undefined) fallbackParsed.set(current, parsed);
      }
    }
    if (parsed === undefined) continue;

    for (const parsedImport of parsed.parsedImports) {
      if (parsedImport.targetRaw.trim().length === 0) continue;
      const resolved = resolveImportTarget(
        parsedImport.targetRaw,
        current,
        allScannedPaths,
        resolutionConfig,
      );
      const targets = resolved === null ? [] : typeof resolved === 'string' ? [resolved] : resolved;
      for (const targetPath of targets) {
        if (!allScannedPaths.has(targetPath)) continue;
        const targetLang = getLanguageFromFilename(targetPath);
        if (
          targetLang !== SupportedLanguages.TypeScript &&
          targetLang !== SupportedLanguages.JavaScript
        ) {
          continue;
        }
        if (visited.has(targetPath)) continue;
        visited.add(targetPath);
        queue.push(targetPath);
      }
    }
  }

  return visited;
}
